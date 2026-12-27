import type { DatabaseSync } from 'node:sqlite';
import { randomUUID } from 'node:crypto';
import type { Session } from './types.js';
import { needsUserAcceptance, type TaskRecord } from './task-model.js';
import type { SessionReport } from './report-model.js';
export const reportScope = (session: Pick<Session, 'route'>) =>
  JSON.stringify([
    session.route.platform,
    session.route.account,
    session.route.conversation,
    session.route.sender,
  ]);
export class ReportStore {
  constructor(
    private db: DatabaseSync,
    private readonly changed?: () => void,
  ) {
    db.exec(
      `CREATE TABLE IF NOT EXISTS session_reports(id TEXT PRIMARY KEY,session_id TEXT NOT NULL,task_id TEXT,task_revision INTEGER,version INTEGER NOT NULL,source_key TEXT UNIQUE NOT NULL,trigger TEXT NOT NULL,state TEXT NOT NULL,scope TEXT NOT NULL,data TEXT NOT NULL,updated_at INTEGER NOT NULL,UNIQUE(session_id,version));CREATE INDEX IF NOT EXISTS reports_pending ON session_reports(state,updated_at);CREATE INDEX IF NOT EXISTS reports_task ON session_reports(task_id,task_revision,trigger);CREATE INDEX IF NOT EXISTS reports_scope ON session_reports(scope,state,updated_at);`,
    );
  }
  request(
    session: Session,
    task: TaskRecord | undefined,
    trigger: SessionReport['trigger'],
    sourceKey: string,
    eventId: number,
    capturePending = false,
  ): SessionReport {
    const old = this.db
      .prepare('SELECT data FROM session_reports WHERE source_key=?')
      .get(sourceKey);
    if (old) {
      const existing = JSON.parse(String(old.data)) as SessionReport;
      if (existing.state === 'failed') {
        existing.state = 'pending';
        existing.quality = 'pending';
        delete existing.warning;
        delete existing.body;
        this.save(existing);
      }
      return existing;
    }
    const now = Date.now(),
      version =
        Number(
          this.db
            .prepare('SELECT max(version) AS n FROM session_reports WHERE session_id=?')
            .get(session.id)?.n ?? 0,
        ) + 1;
    const report: SessionReport = {
      id: randomUUID(),
      sessionId: session.id,
      taskId: task?.id,
      taskRevision: task?.revision,
      version,
      sourceKey,
      trigger,
      sourceStageId: session.currentStageId,
      context: {
        workspace: session.workspace,
        instructions: session.instructions,
        objective: task?.objective ?? session.topicObjective,
        criteria: task?.criteria ?? session.topicCriteria,
      },
      sourceEventId: eventId,
      endEventId: eventId,
      ...(capturePending ? { capturePending: true } : {}),
      state: 'pending',
      quality: 'pending',
      outcome:
        task && needsUserAcceptance(task)
          ? 'submitted'
          : task?.state === 'completed'
            ? 'completed'
            : task?.state === 'review'
              ? 'submitted'
              : task?.state === 'cancelled'
                ? 'cancelled'
                : 'incomplete',
      ...(task?.result ? { taskResult: structuredClone(task.result) } : {}),
      createdAt: now,
      updatedAt: now,
    };
    this.db
      .prepare('INSERT INTO session_reports VALUES (?,?,?,?,?,?,?,?,?,?,?)')
      .run(
        report.id,
        session.id,
        task?.id ?? null,
        task?.revision ?? null,
        version,
        sourceKey,
        trigger,
        report.state,
        reportScope(session),
        JSON.stringify(report),
        now,
      );
    this.changed?.();
    return report;
  }
  get(id: string): SessionReport | undefined {
    const row = this.db.prepare('SELECT data FROM session_reports WHERE id=?').get(id);
    return row ? JSON.parse(String(row.data)) : undefined;
  }
  reusable(sessionId: string, fingerprint: string): SessionReport | undefined {
    return this.list(sessionId, 50).find(
      (r) => r.state === 'ready' && r.evidenceFingerprint === fingerprint && !!r.body,
    );
  }
  retry(id: string): SessionReport {
    const report = this.get(id);
    if (!report) throw Error('报告不存在');
    if (report.state === 'pending' || report.state === 'running') return report;
    if (report.state === 'failed' || (report.state === 'ready' && report.quality !== 'generated')) {
      report.state = 'pending';
      report.quality = 'pending';
      delete report.warning;
      delete report.body;
      this.save(report);
    }
    return report;
  }
  use(id: string, kind: 'close' | 'agent_handoff', targetStageId?: string): void {
    const report = this.get(id);
    if (!report) throw Error('报告不存在');
    report.uses ??= [];
    if (!report.uses.some((u) => u.kind === kind && u.targetStageId === targetStageId)) {
      report.uses.push({ kind, targetStageId, at: Date.now() });
      this.save(report);
    }
  }
  latestReady(sessionIds: string[]): SessionReport[] {
    if (!sessionIds.length) return [];
    return this.db
      .prepare(
        `SELECT data FROM session_reports r WHERE state='ready'
        AND session_id IN (SELECT value FROM json_each(?))
        AND version=(SELECT max(version) FROM session_reports x
          WHERE x.session_id=r.session_id AND x.state='ready')
        ORDER BY updated_at DESC,id`,
      )
      .all(JSON.stringify(sessionIds))
      .map((r) => JSON.parse(String(r.data)));
  }
  save(report: SessionReport): void {
    report.updatedAt = Math.max(Date.now(), report.updatedAt + 1);
    this.db
      .prepare('UPDATE session_reports SET state=?,data=?,updated_at=? WHERE id=?')
      .run(report.state, JSON.stringify(report), report.updatedAt, report.id);
    this.changed?.();
  }
  list(id: string, limit = 20, before = Number.MAX_SAFE_INTEGER): SessionReport[] {
    return this.db
      .prepare(
        'SELECT data FROM session_reports WHERE session_id=? AND version<? ORDER BY version DESC LIMIT ?',
      )
      .all(id, before, Math.min(50, Math.max(1, limit)))
      .map((r) => JSON.parse(String(r.data)));
  }
  pending(): SessionReport[] {
    return this.db
      .prepare(
        "SELECT data FROM session_reports r WHERE state='pending' AND version=(SELECT min(version) FROM session_reports x WHERE x.session_id=r.session_id AND x.state='pending') ORDER BY updated_at LIMIT 64",
      )
      .all()
      .map((r) => JSON.parse(String(r.data)));
  }
  pendingNotifications(): SessionReport[] {
    return this.db
      .prepare(
        `SELECT data FROM session_reports r WHERE state='ready' AND EXISTS
        (SELECT 1 FROM json_each(r.data,'$.notifications') n WHERE json_extract(n.value,'$.state')='pending')
        ORDER BY updated_at LIMIT 64`,
      )
      .all()
      .map((r) => JSON.parse(String(r.data)));
  }
  task(id: string, revision: number): SessionReport | undefined {
    const r = this.db
      .prepare(
        "SELECT data FROM session_reports WHERE task_id=? AND task_revision=? AND trigger='task' ORDER BY version DESC LIMIT 1",
      )
      .get(id, revision);
    return r ? JSON.parse(String(r.data)) : undefined;
  }
  recover(): void {
    for (const row of this.db
      .prepare(
        `SELECT data FROM session_reports r WHERE state='running' OR EXISTS
        (SELECT 1 FROM json_each(r.data,'$.notifications') n WHERE json_extract(n.value,'$.state')='sending')`,
      )
      .all()) {
      const r = JSON.parse(String(row.data)) as SessionReport;
      if (r.state === 'running') r.state = 'pending';
      for (const notice of r.notifications ?? []) {
        if (notice.state !== 'sending') continue;
        notice.state = 'unconfirmed';
        notice.updatedAt = Date.now();
        notice.detail = '通知发送期间服务中断，结果未确认；未自动重发。';
      }
      this.save(r);
    }
  }
  statuses() {
    return this.db
      .prepare(
        `SELECT session_id AS sessionId,max(revision) AS revision,max(received) AS received FROM (
        SELECT session_id,max(updated_at) AS revision,0 AS received FROM session_reports GROUP BY session_id
        UNION ALL
        SELECT session_id,0,max(id) FROM events WHERE type='handoff_received' GROUP BY session_id
      ) GROUP BY session_id`,
      )
      .all();
  }
  experiences(scope: string | undefined, q = '', limit = 20) {
    const rows = this.db
      .prepare(
        `SELECT data FROM session_reports WHERE state='ready' ${scope ? 'AND scope=?' : ''} ${q ? 'AND instr(lower(data),lower(?))>0' : ''} ORDER BY updated_at DESC LIMIT ?`,
      )
      .all(...(scope ? [scope] : []), ...(q ? [q.slice(0, 200)] : []), Math.min(50, limit));
    return rows
      .flatMap((row) => {
        const r = JSON.parse(String(row.data)) as SessionReport;
        return (r.body?.lessons ?? [])
          .filter(
            (lesson) =>
              !q || JSON.stringify(lesson).toLowerCase().includes(q.slice(0, 200).toLowerCase()),
          )
          .map((lesson) => ({
            reportId: r.id,
            sessionId: r.sessionId,
            version: r.version,
            lesson,
          }));
      })
      .slice(0, limit);
  }
}
