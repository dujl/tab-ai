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
  reevaluate(id: string, boundary: string, risk: ApprovalRisk) {
    this.db
      .prepare(
        "UPDATE approval_requests SET boundary=? WHERE id=? AND state IN ('evaluating','awaiting_human')",
      )
      .run(boundary, id);
    this.db
      .prepare('INSERT INTO approval_evaluations VALUES (?,?,?,?)')
      .run(randomUUID(), id, JSON.stringify(risk), Date.now());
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

  grant(sessionId: string, boundary: string, category: string, requestId: string): string {
    const id = randomUUID();
    this.db
      .prepare('INSERT INTO approval_grants VALUES (?,?,?,?,?,0,?)')
      .run(
        id,
        sessionId,
        boundary,
        category,
        Date.now() + 4 * 60 * 60 * 1000,
        JSON.stringify({ requestId }),
      );
    return id;
  }
  match(sessionId: string, boundary: string, category: string): string | undefined {
    const row = this.db
      .prepare(
        'SELECT id FROM approval_grants WHERE session_id=? AND boundary=? AND category=? AND revoked=0 AND expires_at>? ORDER BY expires_at DESC LIMIT 1',
      )
      .get(sessionId, boundary, category, Date.now());
    return row ? String(row.id) : undefined;
  }
  revoke(sessionId: string) {
    this.db.prepare('UPDATE approval_grants SET revoked=1 WHERE session_id=?').run(sessionId);
  }
  records(sessionId: string, limit = 100) {
    return this.db
      .prepare(
        'SELECT r.id,r.state,r.data,r.at,e.data AS evaluation,d.data AS decision,o.state AS nativeState FROM approval_requests r LEFT JOIN approval_evaluations e ON e.rowid=(SELECT max(x.rowid) FROM approval_evaluations x WHERE x.request_id=r.id) LEFT JOIN approval_decisions d ON d.request_id=r.id LEFT JOIN approval_outbox o ON o.request_id=r.id WHERE r.session_id=? ORDER BY r.at DESC LIMIT ?',
      )
      .all(sessionId, Math.min(200, Math.max(1, limit)))
      .map((r) => ({
        id: String(r.id),
        state: String(r.state),
        at: Number(r.at),
        nativeState: r.nativeState,
        data: JSON.parse(String(r.data)),
        risk: JSON.parse(String(r.evaluation)),
        decision: r.decision ? JSON.parse(String(r.decision)) : undefined,
      }));
  }
}
