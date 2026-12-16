import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ApprovalRisk } from './approval-risk.js';

export class ApprovalStore {
  constructor(private db: DatabaseSync) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS approval_requests(id TEXT PRIMARY KEY, session_id TEXT NOT NULL, boundary TEXT NOT NULL, fingerprint TEXT NOT NULL, state TEXT NOT NULL, data TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS approval_requests_session ON approval_requests(session_id,at);
      CREATE TABLE IF NOT EXISTS approval_evaluations(id TEXT PRIMARY KEY, request_id TEXT NOT NULL, data TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS approval_decisions(request_id TEXT PRIMARY KEY, data TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS approval_grants(id TEXT PRIMARY KEY, session_id TEXT NOT NULL, boundary TEXT NOT NULL, category TEXT NOT NULL, expires_at INTEGER NOT NULL, revoked INTEGER NOT NULL DEFAULT 0, data TEXT NOT NULL);
      CREATE INDEX IF NOT EXISTS approval_grants_session ON approval_grants(session_id,boundary,expires_at);
      CREATE TABLE IF NOT EXISTS approval_controls(session_id TEXT PRIMARY KEY, paused INTEGER NOT NULL DEFAULT 0, epoch INTEGER NOT NULL DEFAULT 0);
      CREATE TABLE IF NOT EXISTS approval_scopes(grant_id TEXT PRIMARY KEY, run_id TEXT NOT NULL, scope_key TEXT NOT NULL, label TEXT NOT NULL, last_used INTEGER);
      CREATE TABLE IF NOT EXISTS approval_notices(request_id TEXT NOT NULL, session_id TEXT NOT NULL, channel TEXT NOT NULL, kind TEXT NOT NULL, count INTEGER NOT NULL, state TEXT NOT NULL, at INTEGER NOT NULL, PRIMARY KEY(request_id,kind));
      CREATE INDEX IF NOT EXISTS approval_notices_session ON approval_notices(session_id);
      CREATE TABLE IF NOT EXISTS approval_outbox(request_id TEXT PRIMARY KEY, state TEXT NOT NULL, data TEXT NOT NULL, at INTEGER NOT NULL);
    `);
    if (
      !db
        .prepare('PRAGMA table_info(approval_requests)')
        .all()
        .some((c) => c.name === 'scope_key')
    )
      db.exec('ALTER TABLE approval_requests ADD COLUMN scope_key TEXT');
    db.exec(
      'CREATE UNIQUE INDEX IF NOT EXISTS approval_requests_scope ON approval_requests(scope_key) WHERE scope_key IS NOT NULL',
    );
    // Decisions are historical facts; they never revive pending native RPCs.
    db.prepare(
      "UPDATE approval_requests SET state='interrupted' WHERE state IN ('evaluating','awaiting_human')",
    ).run();
    db.prepare(
      "UPDATE approval_outbox SET state='native_unconfirmed' WHERE state IN ('decided','native_submitted')",
    ).run();
    db.prepare(
      "UPDATE approval_requests SET state='native_unconfirmed' WHERE state IN ('decided','native_submitted')",
    ).run();
    db.prepare('UPDATE approval_grants SET revoked=1 WHERE revoked=0').run();
  }
  request(id: string, sessionId: string, boundary: string, risk: ApprovalRisk, data: unknown) {
    const identity = data as { stageId?: string; runId?: string; nativeRequestId?: string };
    const scope =
      identity.runId && identity.nativeRequestId
        ? JSON.stringify([
            sessionId,
            identity.stageId ?? '',
            identity.runId,
            identity.nativeRequestId,
          ])
        : null;
    this.db
      .prepare(
        'INSERT INTO approval_requests(id,session_id,boundary,fingerprint,state,data,at,scope_key) VALUES (?,?,?,?,?,?,?,?)',
      )
      .run(
        id,
        sessionId,
        boundary,
        risk.fingerprint,
        'evaluating',
        JSON.stringify(data),
        Date.now(),
        scope,
      );
    this.db
      .prepare('INSERT INTO approval_evaluations VALUES (?,?,?,?)')
      .run(randomUUID(), id, JSON.stringify(risk), Date.now());
  }
  // Count human prompts, not silent rule hits. Persist the first offer even
  // when the user ignores it, the RPC times out, or the service restarts.
  firstPolicyPrompt(sessionId: string, requestId: string) {
    return (
      this.db
        .prepare(
          `
      UPDATE approval_requests SET data=json_set(data,'$.policyPrompt',1)
      WHERE id=? AND session_id=? AND state='evaluating' AND NOT EXISTS (
        SELECT 1 FROM approval_requests WHERE session_id=? AND json_extract(data,'$.policyPrompt')=1
      )`,
        )
        .run(requestId, sessionId, sessionId).changes === 1
    );
  }
  state(id: string, state: string) {
    this.db.prepare('UPDATE approval_requests SET state=? WHERE id=?').run(state, id);
  }
  decide(id: string, data: unknown): void {
    // Called within Store.atomic together with the externally visible decision.
    this.db
      .prepare('INSERT INTO approval_decisions VALUES (?,?,?)')
      .run(id, JSON.stringify(data), Date.now());
    this.db
      .prepare('INSERT INTO approval_outbox VALUES (?,?,?,?)')
      .run(id, 'decided', JSON.stringify({ retry: false }), Date.now());
    this.state(id, 'decided');
  }
  native(id: string, state: 'native_submitted' | 'native_accepted' | 'native_unconfirmed') {
    const row = this.db.prepare('SELECT state FROM approval_outbox WHERE request_id=?').get(id);
    if (!row || row.state === 'native_accepted') return;
    this.db
      .prepare('UPDATE approval_outbox SET state=?,at=? WHERE request_id=?')
      .run(state, Date.now(), id);
    this.db
      .prepare(
        "UPDATE approval_requests SET state=? WHERE id=? AND state IN ('decided','native_submitted','native_unconfirmed')",
      )
      .run(state, id);
  }

  control(sessionId: string) {
    const row = this.db
      .prepare('SELECT paused,epoch FROM approval_controls WHERE session_id=?')
      .get(sessionId);
    return { paused: !!row?.paused, epoch: Number(row?.epoch ?? 0) };
  }
  setPaused(sessionId: string, paused: boolean) {
    this.db
      .prepare(
        'INSERT INTO approval_controls VALUES (?,?,1) ON CONFLICT(session_id) DO UPDATE SET paused=excluded.paused,epoch=epoch+1',
      )
      .run(sessionId, Number(paused));
    if (paused)
      this.db.prepare('UPDATE approval_grants SET revoked=1 WHERE session_id=?').run(sessionId);
  }
  grant(
    sessionId: string,
    boundary: string,
    category: string,
    requestId: string,
    runId: string,
    scope: NonNullable<ApprovalRisk['scope']>,
  ): string {
    if (!scope || !runId || this.control(sessionId).paused) throw Error('不能签发本轮授权');
    // Two already pending cards can grant the same scope. Never leave a
    // second hidden copy active after the visible permission is revoked.
    const existing = this.match(sessionId, boundary, category, runId, scope.key);
    if (existing) return existing;
    const id = randomUUID();
    this.db
      .prepare('INSERT INTO approval_grants VALUES (?,?,?,?,?,0,?)')
      .run(
        id,
        sessionId,
        boundary,
        category,
        Date.now() + 4 * 60 * 60 * 1000,
        JSON.stringify({ requestId, version: 3 }),
      );
    this.db
      .prepare('INSERT INTO approval_scopes VALUES (?,?,?,?,NULL)')
      .run(id, runId, scope.key, scope.label);
    return id;
  }
  match(
    sessionId: string,
    boundary: string,
    category: string,
    runId: string,
    scopeKey: string,
  ): string | undefined {
    const row = this.db
      .prepare(
        `
      SELECT id FROM approval_grants g JOIN approval_scopes s ON g.id=s.grant_id
      WHERE session_id=? AND boundary=? AND category=? AND run_id=? AND scope_key=?
      AND revoked=0 AND expires_at>? ORDER BY expires_at DESC LIMIT 1`,
      )
      .get(sessionId, boundary, category, runId, scopeKey, Date.now());
    return row && String(row.id);
  }
  list(sessionId: string, boundary: string) {
    return this.db
      .prepare(
        `
      SELECT id,label,category,expires_at,last_used,data FROM approval_grants g JOIN approval_scopes s ON g.id=s.grant_id
      WHERE session_id=? AND boundary=? AND revoked=0 AND expires_at>? ORDER BY expires_at DESC`,
      )
      .all(sessionId, boundary, Date.now())
      .map((row) => ({
        id: String(row.id),
        label: String(row.label),
        category: String(row.category),
        expiresAt: Number(row.expires_at),
        lastUsed: row.last_used,
        requestId: JSON.parse(String(row.data)).requestId,
      }));
  }
  used(id: string) {
    this.db.prepare('UPDATE approval_scopes SET last_used=? WHERE grant_id=?').run(Date.now(), id);
  }
  revoke(sessionId: string, id?: string) {
    this.db
      .prepare('UPDATE approval_grants SET revoked=1 WHERE session_id=? AND (? IS NULL OR id=?)')
      .run(sessionId, id ?? null, id ?? null);
    this.db
      .prepare(
        'INSERT INTO approval_controls VALUES (?,0,1) ON CONFLICT(session_id) DO UPDATE SET epoch=epoch+1',
      )
      .run(sessionId);
  }
  endRun(sessionId: string, runId: string) {
    this.db
      .prepare(
        'UPDATE approval_grants SET revoked=1 WHERE session_id=? AND revoked=0 AND id IN (SELECT grant_id FROM approval_scopes WHERE run_id=?)',
      )
      .run(sessionId, runId);
  }
  notice(
    sessionId: string,
    requestId: string,
    channel: string,
    kind: 'card' | 'text' | 'digest',
    count: number,
    state: 'sent' | 'unknown',
  ) {
    this.db
      .prepare('INSERT OR IGNORE INTO approval_notices VALUES(?,?,?,?,?,?,?)')
      .run(requestId, sessionId, channel, kind, count, state, Date.now());
  }
  metrics(sessionId: string) {
    const row = this.db
      .prepare(
        `SELECT count(*) as requests,
      count(CASE WHEN json_extract(r.data,'$.reuse')='shadow' THEN 1 END) as shadowCandidates,
      count(DISTINCT json_extract(r.data,'$.runId')) as runsWithRequests,
      count(CASE WHEN json_extract(d.data,'$.source')='human' THEN 1 END) as human,
      count(CASE WHEN json_extract(d.data,'$.source')='grant' THEN 1 END) as reused,
      count(CASE WHEN json_extract(d.data,'$.source')='rule' THEN 1 END) as byRule,
      count(CASE WHEN r.state='timed_out' THEN 1 END) as timedOut,
      count(CASE WHEN r.state='awaiting_human' THEN 1 END) as waiting
      FROM approval_requests r LEFT JOIN approval_decisions d ON r.id=d.request_id WHERE r.session_id=?`,
      )
      .get(sessionId);
    const notices = this.db
      .prepare(
        `SELECT channel,state,kind,count(*) AS reminders,sum(count) AS requests
      FROM approval_notices WHERE session_id=? GROUP BY channel,state,kind`,
      )
      .all(sessionId);
    // The interval union avoids double counting concurrent prompts. This is
    // time with at least one pending decision, not necessarily idle Agent time.
    const waits = this.db
      .prepare(
        `WITH windows AS (
      SELECT r.at AS start,d.at AS finish,max(d.at) OVER (PARTITION BY json_extract(r.data,'$.runId')
        ORDER BY r.at,r.id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS previous
      FROM approval_requests r JOIN approval_decisions d ON r.id=d.request_id
      WHERE r.session_id=? AND json_extract(d.data,'$.source')='human' AND json_extract(r.data,'$.runId') IS NOT NULL)
      SELECT coalesce(sum(max(0,finish-max(start,coalesce(previous,start)))),0) AS humanWaitMs FROM windows`,
      )
      .get(sessionId);
    return { ...row, ...waits, notices };
  }
  records(sessionId: string, limit = 100) {
    return this.db
      .prepare(
        'SELECT r.id,r.state,r.data,r.at,d.at AS decidedAt,e.data AS evaluation,d.data AS decision,o.state AS nativeState FROM approval_requests r LEFT JOIN approval_evaluations e ON e.rowid=(SELECT max(x.rowid) FROM approval_evaluations x WHERE x.request_id=r.id) LEFT JOIN approval_decisions d ON d.request_id=r.id LEFT JOIN approval_outbox o ON o.request_id=r.id WHERE r.session_id=? ORDER BY r.at DESC LIMIT ?',
      )
      .all(sessionId, Math.min(200, Math.max(1, limit)))
      .map((r) => ({
        id: String(r.id),
        state: String(r.state),
        at: Number(r.at),
        decidedAt: r.decidedAt,
        nativeState: r.nativeState,
        data: JSON.parse(String(r.data)),
        risk: JSON.parse(String(r.evaluation)),
        decision: r.decision ? JSON.parse(String(r.decision)) : undefined,
      }));
  }
}
