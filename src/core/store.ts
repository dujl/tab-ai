import { ContinuityStore } from './continuity/store.js';
import { appServerAgents } from '../agents/registry.js';
import { exposeLegacyAdapterFields, getAdapterState, setAdapterState } from './adapter-state.js';
import { z } from 'zod';
import { agentSettingsSchema } from './session-settings.js';
import { agentKindSchema } from './agent-kind.js';
import { executionPolicySchema, successorExecutionPolicy } from './execution-policy.js';
import { taskFailure } from './task-failure.js';
import { approvalBoundary } from './approval-control.js';
import { ApprovalStore } from './approval-store.js';
import { ReportStore } from './report-store.js';
import { AgentStageStore } from './agent-stages.js';
import { UsageLedger } from './usage-ledger.js';
import {
  AUTOMATIC_TASK_TURN_LIMIT,
  LEGACY_TASK_TURN_LIMIT_ERROR,
  inferTaskJobKind,
  taskJobDelivery,
  type TaskRecord,
  type TaskJob,
} from './task-model.js';
import type { DatabaseSync } from 'node:sqlite';
import { DatabaseMaintenance } from './database-maintenance.js';
import { mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import {
  type AgentKind,
  type Incoming,
  type Route,
  type Session,
  type TaskTemplate,
  type SessionCardRecord,
  routeKey,
} from './types.js';
import { restoreToolPayload } from './tool-privacy.js';
import { recentTools } from './tool-progress.js';
import { taskTitle } from './session-title.js';
import { dashboardInstructionsSchema, sessionInstructions } from './session-instructions.js';
import type { TopicUpdate } from './topic-control.js';
import { sessionChildren } from './session-hierarchy.js';
import {
  unifiedTaskPlan,
  hasUnifiedTaskModel,
  TASK_MIGRATION_SCHEMA,
  TASK_SESSION_INDEX,
  UNIFIED_TASK_MIGRATION,
  writeUnifiedTask,
} from './task-migration.js';
import { readCompaction } from './maintenance-diagnostics.js';

export interface StoredEvent {
  id: number;
  stageId?: string;
  sessionId: string;
  type: string;
  text: string;
  at: number;
}
export interface InboxMessage {
  id: string;
  state: 'pending' | 'processing' | 'done' | 'interrupted';
  message: Incoming;
  detail?: string;
}
export const INBOX_LIMITS = {
  rows: 1000,
  bytes: 32 * 1024 * 1024,
  messageBytes: 256 * 1024,
} as const;
export class InboxCapacityError extends Error {}
type StoreChange =
  { kind: 'state' } | { kind: 'event'; sessionId: string; eventId: number; eventType: string };

export const taskTemplateSchema = z
  .object({
    name: z.string().trim().min(1).max(80),
    workspace: z.string().trim().min(1).max(4096).optional(),
    agent: agentKindSchema.optional(),
    settings: agentSettingsSchema.optional(),
    executionPolicy: executionPolicySchema.optional(),
    instructions: dashboardInstructionsSchema.optional(),
    criteria: z.string().max(2000).optional(),
  })
  .strict();

export class Store extends DatabaseMaintenance {
  readonly continuity: ContinuityStore;
  private stmts = new Map<string, ReturnType<DatabaseSync['prepare']>>();
  private stageIds = new Map<string, string | undefined>();
  private stmt(sql: string) {
    let statement = this.stmts.get(sql);
    if (!statement) {
      statement = this.db.prepare(sql);
      this.stmts.set(sql, statement);
    }
    return statement;
  }
  private readonly listeners = new Set<(info: StoreChange) => void>();
  private changeQueue?: StoreChange[];
  private streamRevision = 0;
  get writeRevision(): number {
    return this.streamRevision;
  }
  onChange(listener: (info: StoreChange) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  private changed(info: StoreChange = { kind: 'state' }): void {
    if (this.changeQueue) {
      this.changeQueue.push(info);
      return;
    }
    this.streamRevision++;
    for (const listener of this.listeners) {
      try {
        listener(info);
      } catch {
        // A subscriber cannot invalidate a successful write.
      }
    }
  }
  private _revision = 0;
  private lastChanges = 0;
  private dataVersion = 0;
  // All stores share this connection. SQLite also counts writes by stages, reports,
  // approvals and usage. A rollback can conservatively invalidate one cached view.
  get revision(): number {
    const changes = Number(this.stmt('SELECT total_changes() AS n').get()!.n);
    const version = Number(this.stmt('PRAGMA data_version').get()!.data_version);
    if (version !== this.dataVersion || changes !== this.lastChanges) {
      this._revision += Math.max(1, changes - this.lastChanges);
      this.lastChanges = changes;
      this.dataVersion = version;
    }
    return this._revision;
  }
  private receiptCleanup?: NodeJS.Timeout;
  readonly templates = {
    list: (): TaskTemplate[] =>
      this.stmt('SELECT data FROM task_templates ORDER BY updated_at DESC, rowid DESC')
        .all()
        .map((row) => JSON.parse(String(row.data))),
    get: (id: string): TaskTemplate | undefined => {
      const row = this.stmt('SELECT data FROM task_templates WHERE id=?').get(id);
      return row && JSON.parse(String(row.data));
    },
    create: (input: unknown): TaskTemplate => {
      const now = Date.now();
      const template = {
        ...taskTemplateSchema.parse(input),
        id: randomUUID(),
        createdAt: now,
        updatedAt: now,
      };
      const result = this.stmt(
        'INSERT INTO task_templates(id,name,data,updated_at) SELECT ?,?,?,? WHERE (SELECT count(*) FROM task_templates)<100',
      ).run(template.id, template.name, JSON.stringify(template), now);
      if (!result.changes) throw Error('最多保存 100 个任务模板。');
      this.changed();
      return template;
    },
    update: (id: string, input: unknown): TaskTemplate | undefined => {
      const previous = this.templates.get(id);
      if (!previous) return;
      const template = {
        ...taskTemplateSchema.parse(input),
        id,
        createdAt: previous.createdAt,
        updatedAt: Date.now(),
      };
      if (
        !this.stmt('UPDATE task_templates SET name=?,data=?,updated_at=? WHERE id=?').run(
          template.name,
          JSON.stringify(template),
          template.updatedAt,
          id,
        ).changes
      )
        return;
      this.changed();
      return template;
    },
    delete: (id: string): boolean => {
      if (!this.stmt('DELETE FROM task_templates WHERE id=?').run(id).changes) return false;
      this.changed();
      return true;
    },
  };
  readonly approvals: ApprovalStore;
  readonly reports: ReportStore;
  readonly stages: AgentStageStore;
  readonly usage: UsageLedger;
  private unifiedTasks = false;
  taskModelUnified(): boolean {
    return this.unifiedTasks;
  }
  enableEmptyTaskModel(): void {
    if (this.list().length || this.taskRecords().length)
      throw Error('已有数据请先执行 migrate-tasks');
    this.db.exec(TASK_MIGRATION_SCHEMA);
    this.db.exec(TASK_SESSION_INDEX);
    this.db
      .prepare('INSERT OR IGNORE INTO schema_migrations VALUES (?,?,?)')
      .run(UNIFIED_TASK_MIGRATION, Date.now(), JSON.stringify({ fresh: true }));
    this.unifiedTasks = true;
  }
  private txDepth = 0;
  private savepointSequence = 0;
  // Publish only committed writes. Nested savepoints share the outer queue.
  atomic<T>(fn: () => T): T {
    const sp = this.txDepth ? `sp_${++this.savepointSequence}` : undefined;
    this.db.exec(sp ? `SAVEPOINT ${sp}` : 'BEGIN IMMEDIATE');
    this.txDepth++;
    const outer = this.changeQueue;
    const queue = (this.changeQueue ??= []);
    const start = queue.length;
    let result: T;
    try {
      result = fn();
      this.db.exec(sp ? `RELEASE ${sp}` : 'COMMIT');
    } catch (error) {
      queue.length = start;
      this.stageIds.clear();
      this.db.exec(sp ? `ROLLBACK TO ${sp}; RELEASE ${sp}` : 'ROLLBACK');
      throw error;
    } finally {
      this.txDepth--;
      this.changeQueue = outer;
    }
    if (!outer) {
      this._revision++;
      let stateChanged = false;
      for (const change of queue) {
        if (change.kind === 'state') stateChanged = true;
        else this.changed(change);
      }
      if (stateChanged) this.changed();
    }
    return result;
  }
  private syncInteractiveTasks(id?: string, subtree = false): void {
    if (!this.unifiedTasks) return;
    let sessions: Session[];
    if (id) {
      const seed = subtree
        ? "SELECT ? UNION SELECT s.id FROM sessions s JOIN affected a ON coalesce(json_extract(s.data,'$.parentSessionId'),json_extract(s.data,'$.topicParentId'))=a.id"
        : 'SELECT ?';
      sessions = this.stmt(
        `WITH RECURSIVE affected(id) AS (${seed}),family(id) AS (SELECT id FROM affected UNION SELECT coalesce(json_extract(s.data,'$.parentSessionId'),json_extract(s.data,'$.topicParentId')) FROM sessions s JOIN family f ON s.id=f.id WHERE coalesce(json_extract(s.data,'$.parentSessionId'),json_extract(s.data,'$.topicParentId')) IS NOT NULL) SELECT data FROM sessions WHERE id IN (SELECT id FROM family)`,
      )
        .all(id)
        .map((r) => JSON.parse(String(r.data)) as Session);
    } else sessions = this.list();
    if (!sessions.length) return;
    const ids = sessions.map((s) => s.id),
      taskIds = sessions.flatMap((s) => (s.taskId ? [s.taskId] : [])),
      marks = ids.map(() => '?').join(',');
    const tasks = id
      ? this.db
          .prepare(
            `SELECT data FROM task_records WHERE json_extract(data,'$.sessionId') IN (${marks})${taskIds.length ? ` OR id IN (${taskIds.map(() => '?').join(',')})` : ''}`,
          )
          .all(...ids, ...taskIds)
          .map((r) => JSON.parse(String(r.data)) as TaskRecord)
      : this.taskRecords();
    const first = new Map(
      this.db
        .prepare(
          `SELECT session_id,text FROM events WHERE id IN (SELECT min(id) FROM events WHERE type='user' AND session_id IN (${marks}) GROUP BY session_id)`,
        )
        .all(...ids)
        .map((r) => [String(r.session_id), String(r.text)]),
    );
    const plan = unifiedTaskPlan(sessions, tasks, (session) => first.get(session), false);
    for (const task of plan) writeUnifiedTask(this.db, task);
    if (plan.length) this.changed();
  }
  constructor(directory: string, options: { recover?: boolean } = {}) {
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    chmodSync(directory, 0o700);
    super(directory, { create: true });
    chmodSync(join(directory, 'state.sqlite'), 0o600);
    this.db.exec(`PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;
      PRAGMA temp_store=MEMORY; PRAGMA cache_size=-32000;
      CREATE TABLE IF NOT EXISTS task_templates (id TEXT PRIMARY KEY, name TEXT NOT NULL, data TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS task_templates_updated ON task_templates(updated_at DESC);
      CREATE TABLE IF NOT EXISTS task_records (id TEXT PRIMARY KEY, root_id TEXT NOT NULL, parent_id TEXT, creation_key TEXT UNIQUE NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS task_jobs (id TEXT PRIMARY KEY, task_id TEXT NOT NULL, job_key TEXT UNIQUE NOT NULL, state TEXT NOT NULL, data TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS task_records_root ON task_records(root_id);
      CREATE INDEX IF NOT EXISTS task_records_parent ON task_records(parent_id);
      CREATE INDEX IF NOT EXISTS task_jobs_task_state ON task_jobs(task_id,state,at);
      CREATE INDEX IF NOT EXISTS task_jobs_pending ON task_jobs(state,at);
      CREATE TABLE IF NOT EXISTS topic_updates (id TEXT PRIMARY KEY, parent_id TEXT NOT NULL, child_id TEXT NOT NULL, revision INTEGER NOT NULL, state TEXT NOT NULL, data TEXT NOT NULL, at INTEGER NOT NULL, UNIQUE(child_id,revision));
      CREATE INDEX IF NOT EXISTS topic_updates_parent ON topic_updates(parent_id,state,at);
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, route_key TEXT NOT NULL, data TEXT NOT NULL, updated_at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS sessions_route ON sessions(route_key, updated_at);
      CREATE INDEX IF NOT EXISTS sessions_parent ON sessions(coalesce(json_extract(data,'$.parentSessionId'),json_extract(data,'$.topicParentId')));
      CREATE TABLE IF NOT EXISTS bindings (route_key TEXT PRIMARY KEY, session_id TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS receipts (key TEXT PRIMARY KEY, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS message_inbox (id TEXT PRIMARY KEY, receipt_key TEXT UNIQUE NOT NULL, state TEXT NOT NULL, data TEXT NOT NULL, detail TEXT, at INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS message_inbox_state ON message_inbox(state,at);
      CREATE TABLE IF NOT EXISTS events (id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL, type TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL);
      CREATE TABLE IF NOT EXISTS session_cards (session_id TEXT PRIMARY KEY, id TEXT UNIQUE NOT NULL, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS group_messages (id INTEGER PRIMARY KEY AUTOINCREMENT, account TEXT NOT NULL, chat TEXT NOT NULL, thread TEXT NOT NULL, message_id TEXT NOT NULL, sender TEXT NOT NULL, text TEXT NOT NULL, at INTEGER NOT NULL, UNIQUE(account,message_id));
      CREATE INDEX IF NOT EXISTS group_messages_scope ON group_messages(account,chat,thread,id);
      CREATE TABLE IF NOT EXISTS group_context_cursors (session_id TEXT PRIMARY KEY, last_id INTEGER NOT NULL);
      CREATE INDEX IF NOT EXISTS events_progress ON events(session_id,type,id)
        WHERE type IN ('user','decision','stage_changed','task_result_saved','topic_report_saved','handoff_received','session_reopened');
      CREATE INDEX IF NOT EXISTS events_handoffs ON events(session_id,id) WHERE type='handoff_received';
      CREATE INDEX IF NOT EXISTS events_session ON events(session_id, id);
      CREATE INDEX IF NOT EXISTS events_session_type ON events(session_id,type,id);
    `);
    this.continuity = new ContinuityStore(this.db, () => this.changed());
    if (
      !this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='agent_stages'").get() &&
      this.list().length
    ) {
      const backups = join(directory, 'backups');
      mkdirSync(backups, { recursive: true, mode: 0o700 });
      const file = join(backups, `before-agent-stages-${Date.now()}-${randomUUID()}.sqlite`);
      this.db.prepare('VACUUM INTO ?').run(file);
      chmodSync(file, 0o600);
    }
    if (
      !this.db
        .prepare('PRAGMA table_info(events)')
        .all()
        .some((r) => r.name === 'stage_id')
    )
      this.db.exec('ALTER TABLE events ADD COLUMN stage_id TEXT');
    this.db.exec(
      'CREATE INDEX IF NOT EXISTS events_session_stage_type ON events(session_id,stage_id,type,id)',
    );
    this.stages = new AgentStageStore(this.db, () => this.changed());
    // Metadata-only adoption: never reorder sessions or attribute legacy events to invented stages.
    this.atomic(() => {
      for (const session of this.list()) {
        this.stages.sync(session);
        this.stageIds.set(session.id, session.currentStageId);
        this.db
          .prepare('UPDATE sessions SET data=? WHERE id=?')
          .run(JSON.stringify(session), session.id);
      }
    });
    if (
      !this.db.prepare("SELECT 1 FROM sqlite_master WHERE name='approval_requests'").get() &&
      this.list().length
    ) {
      const backups = join(directory, 'backups');
      mkdirSync(backups, { recursive: true, mode: 0o700 });
      const file = join(backups, `before-risk-approvals-${Date.now()}-${randomUUID()}.sqlite`);
      this.db.prepare('VACUUM INTO ?').run(file);
      chmodSync(file, 0o600);
    }
    this.approvals = new ApprovalStore(this.db, { recover: false });
    this.reports = new ReportStore(this.db, () => this.changed());
    this.usage = new UsageLedger(this.db);
    this.unifiedTasks = hasUnifiedTaskModel(this.db);
    // Establish the baseline after schema setup.
    this.lastChanges = Number(this.stmt('SELECT total_changes() AS n').get()!.n);
    this.dataVersion = Number(this.stmt('PRAGMA data_version').get()!.data_version);
    if (options.recover !== false) this.recover();
  }
  recover(): void {
    this.atomic(() => {
      this.stages.recover();
      this.approvals.recover();
      this.reports.recover();
      for (const session of this.list()) {
        if (session.tokenLedger?.current.status === 'running') {
          this.usage.recover(session);
          this.db
            .prepare('UPDATE sessions SET data=? WHERE id=?')
            .run(JSON.stringify(session), session.id);
        }
        // Recover an explicit native-policy choice from its audit event when the field is absent.
        if (appServerAgents.includes(session.agent) && session.approvalPolicy === undefined) {
          const choice = this.db
            .prepare(
              "SELECT text FROM events WHERE session_id=? AND type='system' AND text LIKE '已修改本会话审批策略：%' ORDER BY id DESC LIMIT 1",
            )
            .get(session.id);
          if (String(choice?.text ?? '').startsWith('已修改本会话审批策略：native；')) {
            session.approvalPolicy = 'native';
            this.db
              .prepare('UPDATE sessions SET data=? WHERE id=?')
              .run(JSON.stringify(session), session.id);
          }
        }
        // Coordination is intrinsic; discard stored topicControl preferences without changing session identity.
        if ('topicControl' in session) {
          delete (session as Session & { topicControl?: boolean }).topicControl;
          this.db
            .prepare('UPDATE sessions SET data=? WHERE id=?')
            .run(JSON.stringify(session), session.id);
        }
        if (session.operation === 'compact') {
          delete session.operation;
          if (session.status === 'running') session.status = 'interrupted';
          this.save(session);
          const last = readCompaction(this.latestEvent(session.id, 'compaction')?.text);
          if (last?.phase === 'running') {
            session.contextUsageInvalidated = true;
            this.save(session);
          }
          if (last && ['accepted', 'running'].includes(last.phase))
            this.event(
              session.id,
              'compaction',
              JSON.stringify({
                ...last,
                phase: last.phase === 'accepted' ? 'failed' : 'unconfirmed',
                updatedAt: Date.now(),
                code: 'service_restarted',
                detail:
                  last.phase === 'accepted'
                    ? '服务重启；原生压缩尚未调用，未自动重试。'
                    : '服务重启，原生压缩结果未确认；未自动重试。',
              }),
            );
          this.event(
            session.id,
            'system',
            '服务重启，原生压缩结果未确认；未自动重试，会话 ID 和历史保留。',
          );
        }
        if (!session.title) {
          const title = taskTitle(this.task(session.id, 'first') ?? '');
          if (title) {
            session.title = title;
            // Metadata backfill must not reorder histories, reopen sessions or change IDs.
            this.db
              .prepare('UPDATE sessions SET data=? WHERE id=?')
              .run(JSON.stringify(session), session.id);
          }
        }
        if (session.status === 'running' || session.status === 'waiting') {
          session.status = 'interrupted';
          this.save(session);
          this.event(session.id, 'system', '服务重启，上一轮已中断；未自动重跑。');
          for (const tool of recentTools(this, session.id))
            if (tool.status === 'running')
              this.event(session.id, 'tool', JSON.stringify({ ...tool, status: 'interrupted' }));
        }
      }
      // Untyped reports cannot establish completion or trigger automatic delivery.
      for (const job of this.topicUpdates().filter((j) => j.state === 'pending' && !j.reason)) {
        job.state = 'cancelled';
        this.saveTopicUpdate(job);
        this.event(
          job.childId,
          'system',
          '旧版本待回传报告未区分阶段进度与最终交付，已取消自动回传；原摘要保留，可明确要求重新汇报。',
        );
      }
      this.recoverTaskJobs();
      for (const job of this.topicUpdates().filter((j) => j.state === 'running')) {
        job.state = 'interrupted';
        this.saveTopicUpdate(job);
        this.event(
          job.parentId,
          'system',
          '服务重启，话题摘要投递轮次结果未确认；未自动重跑，可用 /tab topics 查看已提交成果。',
        );
      }
      this.db.prepare('DELETE FROM group_messages WHERE at < ?').run(Date.now() - 86400_000);
      this.syncInteractiveTasks();
      this.db
        .prepare("UPDATE message_inbox SET state='interrupted',detail=? WHERE state='processing'")
        .run('处理可能已开始，未自动重跑；请核对原文和会话历史。');
      this.db.prepare("DELETE FROM message_inbox WHERE state='done'").run();
      this.pruneReceipts();
    });
    this.receiptCleanup ??= setInterval(() => {
      try {
        this.pruneReceipts();
      } catch {
        console.error('Receipt cleanup failed');
      }
      try {
        this.db.exec('PRAGMA wal_checkpoint(PASSIVE)');
      } catch {
        // Best effort: SQLite also checkpoints automatically.
      }
    }, 60_000).unref();
  }
  taskRecord(id: string): TaskRecord | undefined {
    const row = this.stmt('SELECT data FROM task_records WHERE id=?').get(id);
    return row ? (JSON.parse(String(row.data)) as TaskRecord) : undefined;
  }
  taskRecords(): TaskRecord[] {
    return this.stmt('SELECT data FROM task_records ORDER BY rowid')
      .all()
      .map((r) => JSON.parse(String(r.data)) as TaskRecord);
  }
  taskRecordsByParent(parentId: string): TaskRecord[] {
    return this.stmt('SELECT data FROM task_records WHERE parent_id=? ORDER BY rowid')
      .all(parentId)
      .map((r) => JSON.parse(String(r.data)));
  }
  taskRecordsByRoot(rootId: string): TaskRecord[] {
    return this.stmt('SELECT data FROM task_records WHERE root_id=? ORDER BY rowid')
      .all(rootId)
      .map((r) => JSON.parse(String(r.data)));
  }
  taskCounts(parent: TaskRecord): { total: number; direct: number } {
    const row = this.stmt(
      'SELECT count(*) AS total, count(*) FILTER (WHERE parent_id=?) AS direct FROM task_records WHERE root_id=?',
    ).get(parent.id, parent.rootId)!;
    return { total: Number(row.total), direct: Number(row.direct) };
  }
  taskByKey(key: string): TaskRecord | undefined {
    const row = this.stmt('SELECT data FROM task_records WHERE creation_key=?').get(key);
    return row ? (JSON.parse(String(row.data)) as TaskRecord) : undefined;
  }
  saveTask(task: TaskRecord): void {
    // A running job can still hold a snapshot from before a user rename.
    const current = this.taskRecord(task.id);
    if (current?.titleRevision && current.titleRevision > (task.titleRevision ?? 0)) {
      task.title = current.title;
      task.titleRevision = current.titleRevision;
    }
    task.updatedAt = Date.now();
    writeUnifiedTask(this.db, task);
    this.changed();
  }
  continuityGet<T>(kind: string, key: string): T | undefined {
    return this.continuity.get<T>(kind, key);
  }
  continuityList<T>(kind: string, limit = -1): T[] {
    return this.continuity.list<T>(kind, limit);
  }
  continuitySave(kind: string, key: string, data: unknown) {
    this.continuity.save(kind, key, data);
  }
  continuityPrune(kind: string, before: number) {
    this.continuity.prune(kind, before);
  }
  taskJobs(state?: TaskJob['state']): TaskJob[] {
    const rows = state
      ? this.stmt('SELECT data FROM task_jobs WHERE state=? ORDER BY at,rowid').all(state)
      : this.stmt('SELECT data FROM task_jobs ORDER BY at,rowid').all();
    return rows.map((r) => JSON.parse(String(r.data)) as TaskJob);
  }
  taskJobsByTask(taskId: string, states?: TaskJob['state'][]): TaskJob[] {
    if (states?.length === 0) return [];
    const filter = states ? ` AND state IN (${states.map(() => '?').join(',')})` : '';
    return this.stmt(`SELECT data FROM task_jobs WHERE task_id=?${filter} ORDER BY at,rowid`)
      .all(taskId, ...(states ?? []))
      .map((r) => JSON.parse(String(r.data)));
  }
  taskJobById(id: string): TaskJob | undefined {
    const row = this.stmt('SELECT data FROM task_jobs WHERE id=?').get(id);
    return row ? JSON.parse(String(row.data)) : undefined;
  }
  activeTaskJobs(): TaskJob[] {
    return this.stmt(
      "SELECT data FROM task_jobs WHERE state IN ('pending','running','held') ORDER BY at,rowid",
    )
      .all()
      .map((r) => JSON.parse(String(r.data)));
  }
  scheduledTaskJobs(): TaskJob[] {
    // Persist each exchanged slot so consuming one message never moves the other
    // ahead of an intervening internal job or another task.
    return this.stmt(
      `SELECT data FROM task_jobs WHERE state='pending'
        ORDER BY coalesce(json_extract(data,'$.queueOrder[0]'),at),
                 coalesce(json_extract(data,'$.queueOrder[1]'),rowid)`,
    )
      .all()
      .map((row) => JSON.parse(String(row.data)) as TaskJob);
  }
  taskJobSlot(job: TaskJob): [number, number] {
    if (job.queueOrder) return job.queueOrder;
    const row = this.stmt('SELECT rowid FROM task_jobs WHERE id=?').get(job.id);
    if (!row) throw Error('消息已出队，请刷新队列。');
    return [job.at, Number(row.rowid)];
  }
  taskJobByKey(key: string): TaskJob | undefined {
    const row = this.stmt('SELECT data FROM task_jobs WHERE job_key=?').get(key);
    return row ? (JSON.parse(String(row.data)) as TaskJob) : undefined;
  }
  enqueueTask(
    taskId: string,
    key: string,
    text: string,
    metadata?: Pick<TaskJob, 'kind' | 'delivery' | 'parentReport' | 'origin' | 'questionBatch'>,
  ): TaskJob {
    const existing = this.taskJobByKey(key);
    if (existing) return existing;
    const job: TaskJob = {
      id: randomUUID(),
      taskId,
      key,
      text,
      state: 'pending',
      at: Date.now(),
      ...metadata,
    };
    job.kind ??= inferTaskJobKind(job);
    const delivery = taskJobDelivery(job);
    if (delivery) job.delivery = delivery;
    this.stmt('INSERT INTO task_jobs VALUES (?,?,?,?,?,?)').run(
      job.id,
      taskId,
      key,
      job.state,
      JSON.stringify(job),
      job.at,
    );
    this.changed();
    return job;
  }
  saveTaskJob(job: TaskJob): void {
    this.stmt('UPDATE task_jobs SET state=?,data=? WHERE id=?').run(
      job.state,
      JSON.stringify(job),
      job.id,
    );
    this.changed();
  }
  private recoverTaskJobs(): void {
    // Native question callbacks cannot survive a restart.
    for (const job of [...this.taskJobs('pending'), ...this.taskJobs('held')]) {
      if (!job.questionBatch) continue;
      job.state = 'cancelled';
      this.saveTaskJob(job);
    }
    for (const job of this.taskJobs('running')) {
      job.state = 'interrupted';
      job.outcome = 'interrupted';
      this.saveTaskJob(job);
      // A merged turn records one failure, even if it consumed several messages.
      if (job.mergedInto) continue;
      const task = this.taskRecord(job.taskId);
      if (task && !['completed', 'review', 'cancelled'].includes(task.state)) {
        const recovery = task.recoveries?.find((r) => r.id === job.recoveryId);
        if (recovery) {
          recovery.state = 'failed';
          recovery.message = '服务重启，恢复轮次结果未确认；请先核对已有产物。';
        }
        const session = task.sessionId && this.get(task.sessionId);
        if (session)
          task.failure = taskFailure(
            session,
            new Error('服务重启，上一执行轮次的操作结果未知；请先核对已有产物和回执。'),
            true,
            task.failure,
          );
        task.state = 'blocked';
        task.error =
          '服务重启，上轮可能已执行部分操作；未自动重跑。请使用 /tab task-resume 明确继续。';
        this.saveTask(task);
      }
    }
    for (const task of this.taskRecords())
      if (task.state === 'provisioning') {
        task.state = 'blocked';
        task.error = '创建过程被中断，话题投递结果可能未知；未重复创建。';
        this.saveTask(task);
      } else if (
        task.state === 'blocked' &&
        task.autoTurns >= AUTOMATIC_TASK_TURN_LIMIT &&
        task.error === LEGACY_TASK_TURN_LIMIT_ERROR
      ) {
        this.atomic(() => {
          for (const job of this.taskJobs('pending')) {
            if (job.taskId !== task.id) continue;
            job.state = 'held';
            job.holdReason = 'legacy_turn_limit';
            this.saveTaskJob(job);
          }
          task.state = 'waiting';
          delete task.error;
          this.saveTask(task);
        });
      }
  }
  claim(key: string): boolean {
    return (
      this.stmt('INSERT OR IGNORE INTO receipts VALUES (?, ?)').run(key, Date.now()).changes === 1
    );
  }
  acceptIncoming(message: Incoming): string | undefined {
    return this.atomic(() => {
      const key = JSON.stringify([message.route.platform, message.route.account, message.id]);
      if (!this.claim(key)) return;
      const id = randomUUID();
      // Persist normalized text and route only, never signed callbacks or raw events.
      const source: Incoming = {
        id: message.id,
        text: message.text,
        route: { ...message.route },
        direct: message.direct,
        receivedAt: message.receivedAt ?? Date.now(),
      };
      const data = JSON.stringify(source);
      const size = Buffer.byteLength(data);
      if (size > INBOX_LIMITS.messageBytes)
        throw new InboxCapacityError(
          '消息超过收件箱单条 256 KiB 限制，本条未接收或执行；请缩短后重发。',
        );
      const usage = this.stmt(
        'SELECT count(*) AS rows,coalesce(sum(length(CAST(data AS BLOB)) + 1024),0) AS bytes FROM message_inbox',
      ).get()!;
      // Reserve space for an interruption diagnostic. The enclosing transaction
      // rolls the receipt back on rejection, allowing an explicit later retry.
      if (
        Number(usage.rows) >= INBOX_LIMITS.rows ||
        Number(usage.bytes) + size + 1024 > INBOX_LIMITS.bytes
      )
        throw new InboxCapacityError(
          '收件箱已达 1000 条或 32 MiB 上限，本条未接收或执行。请用 /tab inbox 核对中断记录，确认后用 /tab inbox dismiss <短ID> 清理，再重新发送。',
        );
      this.stmt('INSERT INTO message_inbox VALUES (?,?,?,?,?,?)').run(
        id,
        key,
        'pending',
        data,
        null,
        Date.now(),
      );
      return id;
    });
  }
  inbox(): InboxMessage[] {
    return this.stmt(
      "SELECT id,state,data,detail FROM message_inbox WHERE state != 'done' ORDER BY at,rowid",
    )
      .all()
      .map((row) => ({
        id: String(row.id),
        state: String(row.state) as InboxMessage['state'],
        message: JSON.parse(String(row.data)) as Incoming,
        ...(row.detail ? { detail: String(row.detail) } : {}),
      }));
  }
  startIncoming(id: string): boolean {
    return (
      this.stmt("UPDATE message_inbox SET state='processing' WHERE id=? AND state='pending'").run(
        id,
      ).changes === 1
    );
  }
  finishIncoming(id: string, interrupted = false, detail?: string): void {
    if (!interrupted) {
      this.releaseIncoming(id);
      return;
    }
    this.stmt("UPDATE message_inbox SET state='interrupted',detail=? WHERE id=?").run(
      detail?.slice(0, 256) ?? null,
      id,
    );
  }
  dismissIncoming(id: string): boolean {
    return this.releaseIncoming(id, true);
  }
  private releaseIncoming(id: string, interruptedOnly = false): boolean {
    return this.atomic(() => {
      const condition = interruptedOnly ? "id=? AND state='interrupted'" : 'id=?';
      this.stmt(
        `UPDATE receipts SET at=? WHERE key IN (SELECT receipt_key FROM message_inbox WHERE ${condition})`,
      ).run(Date.now(), id);
      return this.stmt(`DELETE FROM message_inbox WHERE ${condition}`).run(id).changes === 1;
    });
  }
  private pruneReceipts(): void {
    this.stmt(
      'DELETE FROM receipts WHERE at < ? AND key NOT IN (SELECT receipt_key FROM message_inbox)',
    ).run(Date.now() - 7 * 86400_000);
  }
  get(id: string): Session | undefined {
    const row = this.stmt('SELECT data FROM sessions WHERE id=?').get(id);
    return row ? exposeLegacyAdapterFields(JSON.parse(String(row.data))) : undefined;
  }
  current(route: Route): Session | undefined {
    const row = this.stmt('SELECT session_id FROM bindings WHERE route_key=?').get(routeKey(route));
    return row ? this.get(String(row.session_id)) : undefined;
  }
  topicUpdates(): TopicUpdate[] {
    return this.stmt('SELECT data FROM topic_updates ORDER BY at,rowid')
      .all()
      .map((r) => JSON.parse(String(r.data)) as TopicUpdate);
  }
  saveTopicUpdate(job: TopicUpdate): void {
    this.stmt(
      'INSERT INTO topic_updates VALUES (?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET parent_id=excluded.parent_id,state=excluded.state,data=excluded.data',
    ).run(job.id, job.parentId, job.childId, job.revision, job.state, JSON.stringify(job), job.at);
  }
  create(
    route: Route,
    agent: AgentKind,
    workspace: string,
    instructions?: string,
    channelContext?: Session['channelContext'],
    taskId?: string,
    executionPolicy?: Session['executionPolicy'],
  ): Session {
    const additions = sessionInstructions(instructions);
    const session: Session = {
      id: randomUUID(),
      routeKey: routeKey(route),
      route,
      agent,
      workspace,
      ...(taskId ? { taskId } : {}),
      ...(additions ? { instructions: additions } : {}),
      ...(channelContext ? { channelContext } : {}),
      ...(executionPolicy ? { executionPolicy: structuredClone(executionPolicy) } : {}),
      status: 'idle',
      createdAt: Date.now(),
      updatedAt: Date.now(),
    };
    this.save(session);
    this.bind(session);
    return session;
  }
  bind(session: Session): void {
    this.stmt('INSERT OR REPLACE INTO bindings VALUES (?, ?)').run(session.routeKey, session.id);
  }
  attachTaskTopic(id: string, expectedRouteKey: string, destination: Incoming): Session {
    return this.atomic(() => {
      const session = this.get(id);
      if (
        !session?.taskId ||
        session.routeKey !== expectedRouteKey ||
        this.current(session.route)?.id !== id
      )
        throw Error('任务入口绑定已变化');
      const target = destination.route;
      if (
        target.platform !== 'lark' ||
        !target.thread.startsWith('om_') ||
        ['platform', 'account', 'conversation', 'sender'].some(
          (k) => (target as any)[k] !== (session.route as any)[k],
        )
      )
        throw Error('仅可补建原 BOT、原聊天和原用户的任务话题');
      const occupied = this.current(target);
      if (occupied && occupied.id !== id) throw Error('目标话题已绑定其他会话');
      this.stmt('DELETE FROM bindings WHERE route_key=? AND session_id=?').run(
        session.routeKey,
        id,
      );
      session.route = { ...target };
      session.routeKey = routeKey(target);
      session.ownedTopicRoot = destination.ownedTopicRoot;
      delete session.imEntry;
      this.save(session);
      this.bind(session);
      const task = this.taskRecord(session.taskId);
      if (!task) throw Error('任务不存在');
      task.route = { ...target };
      this.saveTask(task);
      return session;
    });
  }
  resetSession(previous: Session): Session {
    return this.atomic(() => {
      if (this.current(previous.route)?.id !== previous.id)
        throw new Error('会话绑定已变化，未重置。');
      const fresh = this.create(
        previous.route,
        previous.agent,
        previous.workspace,
        previous.instructions,
        previous.channelContext,
        undefined,
        successorExecutionPolicy(previous.executionPolicy),
      );
      if (previous.topicReportsPaused) fresh.topicReportsPaused = true;
      if (previous.parentSessionId) fresh.parentSessionId = previous.parentSessionId;
      if (previous.topicParentId) fresh.topicParentId = previous.topicParentId;
      if (previous.topicObjective) fresh.topicObjective = previous.topicObjective;
      if (previous.topicCriteria) fresh.topicCriteria = previous.topicCriteria;
      for (const child of sessionChildren(this.list(), previous)) {
        child.parentSessionId = fresh.id;
        if (child.topicParentId) child.topicParentId = fresh.id;
        this.save(child);
      }
      for (const job of this.topicUpdates().filter(
        (j) =>
          (j.parentId === previous.id || j.childId === previous.id) &&
          ['pending', 'running'].includes(j.state),
      )) {
        job.state = 'cancelled';
        this.saveTopicUpdate(job);
      }
      if (previous.settings) fresh.settings = structuredClone(previous.settings);
      for (const agent of appServerAgents) {
        const snapshot = getAdapterState<string>(previous, agent, 'developerInstructions');
        if (snapshot !== undefined)
          setAdapterState(fresh, agent, 'developerInstructions', snapshot);
      }
      exposeLegacyAdapterFields(fresh);
      if (previous.ownedTopicRoot) fresh.ownedTopicRoot = previous.ownedTopicRoot;
      this.save(fresh);
      this.save({ ...previous, status: 'closed' });
      this.event(
        previous.id,
        'system',
        `会话已重置，新会话：${fresh.id}；旧历史和原生会话 ID 保留。`,
      );
      this.event(
        fresh.id,
        'system',
        `由 ${previous.id} 重置创建；未继承旧 Agent 对话、待执行任务或附件。`,
      );
      // The new native context must not replay previously collected group messages.
      const r = fresh.route,
        through = this.stmt(
          'SELECT MAX(id) AS id FROM group_messages WHERE account=? AND chat=? AND thread=?',
        ).get(r.account, r.conversation, r.thread);
      this.markGroupContext(fresh.id, Number(through?.id ?? 0));
      return fresh;
    });
  }
  replaceMainWorkspace(previous: Session, workspace: string): Session {
    if (previous.route.thread) throw Error('主会话绑定已变化');
    return this.replaceSessionWorkspace(previous, workspace);
  }
  replaceSessionWorkspace(previous: Session, workspace: string): Session {
    return this.atomic(() => {
      if (this.current(previous.route)?.id !== previous.id) throw new Error('会话绑定已变化');
      const updated = { ...previous, workspace };
      this.save(updated);
      if (previous.taskId) {
        const task = this.taskRecord(previous.taskId);
        if (!task) throw Error('任务记录不存在');
        task.workspace = workspace;
        this.saveTask(task);
      }
      this.event(
        previous.id,
        'system',
        `工作目录已从 ${previous.workspace} 切换至 ${workspace}；保留当前会话、原生上下文和设置，下一轮使用新目录。`,
      );
      return updated;
    });
  }
  save(session: Session): void {
    const before = this.get(session.id),
      stamp = session.updatedAt;
    if (before?.titleRevision && before.titleRevision > (session.titleRevision ?? 0)) {
      session.title = before.title;
      session.titleRevision = before.titleRevision;
    }
    try {
      this.atomic(() => {
        this.stages.sync(session, before);
        // A later return to the old boundary must not resurrect a grant.
        if (
          before &&
          (session.status === 'closed' ||
            approvalBoundary(before, false) !== approvalBoundary(session, false))
        )
          this.approvals.invalidateBoundary(
            session.id,
            session.status === 'closed' ? null : approvalBoundary(session),
          );
        session.updatedAt = Date.now();
        this.stmt('INSERT OR REPLACE INTO sessions VALUES (?,?,?,?)').run(
          session.id,
          session.routeKey,
          JSON.stringify(session),
          session.updatedAt,
        );
        const hierarchyChanged =
          before?.parentSessionId !== session.parentSessionId ||
          before?.topicParentId !== session.topicParentId ||
          before?.taskId !== session.taskId;
        if (
          !before ||
          hierarchyChanged ||
          before.title !== session.title ||
          before.status !== session.status ||
          before.workspace !== session.workspace ||
          before.agent !== session.agent
        )
          this.syncInteractiveTasks(session.id, hierarchyChanged);
        this.changed();
      });
      this.stageIds.set(session.id, session.currentStageId);
    } catch (error) {
      session.updatedAt = stamp;
      throw error;
    }
  }
  list(): Session[] {
    return this.stmt('SELECT data FROM sessions ORDER BY updated_at DESC')
      .all()
      .map((row) => exposeLegacyAdapterFields(JSON.parse(String(row.data))));
  }
  updateEvent(id: number, text: string): void {
    // A completion in the same millisecond as a poll must cross its strict at > cursor.
    const row = this.stmt(
      'UPDATE events SET text=?, at=max(at+1,?) WHERE id=? AND text<>? RETURNING session_id,type',
    ).get(text, Math.max(Date.now(), this.transcriptWatermark + 1), id, text);
    if (row)
      this.changed({
        kind: 'event',
        sessionId: String(row.session_id),
        eventId: id,
        eventType: String(row.type),
      });
  }
  private currentStageId(sessionId: string) {
    if (!this.stageIds.has(sessionId)) {
      const row = this.stmt(
        "SELECT json_extract(data,'$.currentStageId') AS s FROM sessions WHERE id=?",
      ).get(sessionId);
      this.stageIds.set(sessionId, typeof row?.s === 'string' ? row.s : undefined);
    }
    return this.stageIds.get(sessionId);
  }
  event(sessionId: string, type: string, text: string): StoredEvent {
    return this.atomic(() => {
      const at = Date.now(),
        stageId = this.currentStageId(sessionId),
        result = this.stmt(
          'INSERT INTO events(session_id,type,text,at,stage_id) VALUES (?,?,?,?,?)',
        ).run(sessionId, type, text, at, stageId ?? null);
      if (type === 'user') this.syncInteractiveTasks(sessionId);
      this.changed({
        kind: 'event',
        sessionId,
        eventId: Number(result.lastInsertRowid),
        eventType: type,
      });
      return {
        id: Number(result.lastInsertRowid),
        sessionId,
        type,
        text,
        at,
        stageId,
      };
    });
  }
  reportEvidence(id: string, end: number) {
    const total = Number(
      this.stmt(
        "SELECT count(*) AS n FROM events WHERE session_id=? AND id<=? AND type IN ('user','response','tool','system','context_reset','topic_progress','task_progress')",
      ).get(id, end)?.n ?? 0,
    );
    const rows = this.stmt(
      "SELECT id,type,text,at FROM (SELECT id,type,text,at FROM events WHERE session_id=? AND id<=? AND type IN ('user','response','tool','system','context_reset','topic_progress','task_progress') ORDER BY id DESC LIMIT 200) ORDER BY id",
    ).all(id, end) as unknown as { id: number; type: string; text: string; at: number }[];
    for (const r of rows)
      if (r.type === 'tool') {
        try {
          const t = JSON.parse(r.text);
          r.text = JSON.stringify({ name: t.name, status: t.status, exitCode: t.exitCode });
        } catch {
          r.text = '{}';
        }
      }
    let budget = 48000,
      clipped = total > rows.length;
    const bounded = rows
      .reverse()
      .flatMap((r) => {
        if (budget <= 0) {
          clipped = true;
          return [];
        }
        const raw = String(r.text),
          text = raw.slice(0, Math.min(3000, budget));
        budget -= text.length;
        if (raw.length > text.length) clipped = true;
        return [{ ...r, text }];
      })
      .reverse();
    return {
      total,
      truncated: clipped,
      events: bounded.map((r) => {
        if (r.type === 'tool') {
          try {
            const t = JSON.parse(String(r.text));
            return {
              id: r.id,
              type: r.type,
              text: JSON.stringify({ name: t.name, status: t.status, exitCode: t.exitCode }),
              at: r.at,
            };
          } catch {
            return { id: r.id, type: r.type, text: '工具记录无法解析', at: r.at };
          }
        }
        return { ...r, text: String(r.text).slice(0, 3000) };
      }),
    };
  }
  // Seek the tail of each relevant event stream using events_session_type.
  // Polls, tool output and ordinary session metadata writes must not move a task.
  lastProgressAt(id: string): number | undefined {
    const row = this.stmt(
      `
      WITH kinds(kind) AS (VALUES ('user'),('decision'),('stage_changed'),
        ('task_result_saved'),('topic_report_saved'),('handoff_received'),('session_reopened'))
      SELECT max((SELECT at FROM events WHERE session_id=? AND type=kind
                  AND CASE WHEN type='decision' AND json_valid(text)
                       THEN coalesce(json_extract(text,'$.automatic'),0)=0 ELSE 1 END
                  ORDER BY id DESC LIMIT 1)) AS stamp FROM kinds
    `,
    ).get(id);
    return row?.stamp == null ? undefined : Number(row.stamp);
  }
  progressBySession() {
    // Match lastProgressAt even if the clock moved backwards between two events.
    const rows = this.stmt(
      `
      WITH latest AS (
        SELECT session_id,type,max(id) id FROM events
        WHERE type IN ('user','decision','stage_changed','task_result_saved','topic_report_saved','handoff_received','session_reopened')
          AND CASE WHEN type='decision' AND json_valid(text)
            THEN coalesce(json_extract(text,'$.automatic'),0)=0 ELSE 1 END
        GROUP BY session_id,type
      )
      SELECT session_id,max(at) AS stamp,max(at) FILTER (WHERE type='user') AS lastUser
      FROM events WHERE id IN (SELECT id FROM latest) GROUP BY session_id
    `,
    ).all();
    return new Map(
      rows.map((row) => [
        String(row.session_id),
        {
          stamp: Number(row.stamp),
          lastUser: row.lastUser == null ? undefined : Number(row.lastUser),
        },
      ]),
    );
  }
  lastEventId(id: string): number {
    return Number(this.stmt('SELECT max(id) AS n FROM events WHERE session_id=?').get(id)?.n ?? 0);
  }
  relayEvidenceId(id: string, endEventId = Number.MAX_SAFE_INTEGER): number {
    return Number(
      this.stmt(
        `SELECT coalesce(max(id),0) n FROM events WHERE session_id=? AND id<=?
      AND type IN ('user','response','assistant','tool','agent_input','context_reset',
      'topic_progress','task_progress','topic_report_saved','task_result_saved',
      'handoff_received','session_reopened')`,
      ).get(id, endEventId)?.n,
    );
  }
  reportCutoff(id: string, after: number): number {
    const opened = this.stmt(
      "SELECT min(id) AS n FROM events WHERE session_id=? AND id>? AND type='session_reopened'",
    ).get(id, after)?.n;
    return opened ? Number(opened) - 1 : this.lastEventId(id);
  }
  task(sessionId: string, position: 'first' | 'last' = 'last'): string | undefined {
    const row = this.stmt(
      `SELECT text FROM events WHERE session_id=? AND type='user' ORDER BY id ${position === 'first' ? 'ASC' : 'DESC'} LIMIT 1`,
    ).get(sessionId);
    return row ? String(row.text) : undefined;
  }
  events(sessionId: string, limit = 200): StoredEvent[] {
    return this.stmt(
      'SELECT * FROM (SELECT id, session_id as sessionId, stage_id AS stageId, type, text, at FROM events WHERE session_id=? ORDER BY id DESC LIMIT ?) ORDER BY id',
    ).all(sessionId, limit) as unknown as StoredEvent[];
  }
  eventsByTypes(
    sessionId: string,
    types: string[],
    options: { afterId?: number; beforeId?: number; limit?: number } = {},
  ): StoredEvent[] {
    if (!types.length) return [];
    const rows = this.stmt(
      `SELECT id,session_id AS sessionId,stage_id AS stageId,type,text,at
      FROM events INDEXED BY events_session_type
      WHERE session_id=? AND type IN (${types.map(() => '?').join(',')}) AND id>? AND id<?
      ORDER BY id DESC LIMIT ?`,
    ).all(
      sessionId,
      ...types,
      options.afterId ?? 0,
      options.beforeId ?? Number.MAX_SAFE_INTEGER,
      options.limit ?? 1000,
    );
    return rows.reverse() as unknown as StoredEvent[];
  }
  eventById(sessionId: string, eventId: number): StoredEvent | undefined {
    return this.stmt(
      'SELECT id, session_id AS sessionId, stage_id AS stageId, type, text, at FROM events WHERE session_id=? AND id=?',
    ).get(sessionId, eventId) as StoredEvent | undefined;
  }
  handoffEvents(sessionId: string): StoredEvent[] {
    return this.stmt(
      "SELECT id,session_id AS sessionId,stage_id AS stageId,type,text,at FROM events WHERE session_id=? AND type='handoff_received' ORDER BY id DESC LIMIT 100",
    ).all(sessionId) as unknown as StoredEvent[];
  }
  // Page each indexed stream separately. Do not hold a SQLite cursor across search yields.
  *searchMessages(sessionId: string) {
    const page = this.stmt(
      'SELECT id,text FROM events WHERE session_id=? AND type=? AND id<? ORDER BY id DESC LIMIT 100',
    );
    for (const type of ['user', 'assistant'] as const) {
      let before = Number.MAX_SAFE_INTEGER;
      for (;;) {
        const rows = page.all(sessionId, type, before);
        for (const row of rows) {
          before = Number(row.id);
          yield { type, text: String(row.text) };
        }
        if (rows.length < 100) break;
      }
    }
  }
  private transcriptWatermark = 0;
  transcriptEvents(
    sessionId: string,
    before = Number.MAX_SAFE_INTEGER,
    limit = 120,
    stageId?: string,
    delta?: { after: number; updatedAfter?: number; minId?: number },
  ): StoredEvent[] {
    const range = delta
      ? 'id>=? AND (id>? OR (at>? AND id>=?)) ORDER BY id ASC LIMIT 240'
      : 'id<? ORDER BY id DESC LIMIT ?';
    const rows = this.stmt(
      `SELECT id,session_id AS sessionId,stage_id AS stageId,type,text,at FROM events ${stageId ? 'INDEXED BY events_session_stage_type' : ''}
      WHERE session_id=? ${stageId ? 'AND stage_id=?' : ''} AND type IN ('user','assistant','tool','agent_tool','agent_input','error','decision','agent_run','topic_summary_input','task_report_read')
      AND ${range}`,
    ).all(
      sessionId,
      ...(stageId ? [stageId] : []),
      ...(delta
        ? [
            delta.updatedAfter === undefined
              ? delta.after + 1
              : Math.min(delta.minId ?? 1, delta.after + 1),
            delta.after,
            delta.updatedAfter ?? Number.MAX_SAFE_INTEGER,
            delta.minId ?? 1,
          ]
        : [before, limit + 1]),
    ) as unknown as StoredEvent[];
    for (const row of rows) this.transcriptWatermark = Math.max(this.transcriptWatermark, row.at);
    // Only the full transcript needs the external payload. Keep previews if it has expired.
    for (const row of rows) {
      if (row.type !== 'agent_tool' || !row.text.includes('Blob"')) continue;
      try {
        const tool = JSON.parse(row.text);
        restoreToolPayload(tool, this.blobs, 256 * 1024);
        row.text = JSON.stringify(tool);
      } catch {
        // Preserve malformed legacy events verbatim.
      }
    }
    return rows;
  }
  latestEvent(sessionId: string, type: string): StoredEvent | undefined {
    return this.stmt(
      'SELECT id,session_id AS sessionId,stage_id AS stageId,type,text,at FROM events WHERE session_id=? AND type=? ORDER BY id DESC LIMIT 1',
    ).get(sessionId, type) as unknown as StoredEvent | undefined;
  }
  planEvents(sessionId: string, limit: number, before?: number): StoredEvent[] {
    return this.stmt(
      "WITH latest AS (SELECT id,session_id AS sessionId,stage_id AS stageId,type,text,at,row_number() OVER (PARTITION BY json_extract(text,'$.runId') ORDER BY id DESC) AS rank FROM events WHERE session_id=? AND type='agent_plan' AND json_valid(text) AND json_extract(text,'$.runId') IS NOT NULL) SELECT id,sessionId,stageId,type,text,at FROM latest WHERE rank=1 AND (? IS NULL OR id<?) ORDER BY id DESC LIMIT ?",
    ).all(sessionId, before ?? null, before ?? null, limit) as unknown as StoredEvent[];
  }
  planRunEvent(sessionId: string, runId: string): StoredEvent | undefined {
    return this.stmt(
      "SELECT id,session_id AS sessionId,stage_id AS stageId,type,text,at FROM events WHERE session_id=? AND type='agent_run' AND json_valid(text) AND json_extract(text,'$.runId')=? ORDER BY id DESC LIMIT 1",
    ).get(sessionId, runId) as unknown as StoredEvent | undefined;
  }
  recordEvents(
    sessionId: string,
    query: import('./execution-records.js').RecordQuery,
  ): StoredEvent[] {
    const filter = "(? IS NULL OR id<?) AND (?='' OR instr(lower(text),lower(?))>0)";
    const sql =
      query.kind === 'tools'
        ? `WITH latest AS (SELECT id,session_id AS sessionId,type,text,at,row_number() OVER (PARTITION BY json_extract(text,'$.runId'),json_extract(text,'$.id') ORDER BY id DESC) AS rank FROM events WHERE session_id=? AND type='tool' AND json_valid(text) AND json_extract(text,'$.runId') IS NOT NULL AND json_extract(text,'$.id') IS NOT NULL) SELECT id,sessionId,type,text,at FROM latest WHERE rank=1 AND ${filter} ORDER BY id DESC LIMIT ?`
        : `SELECT id,session_id AS sessionId,stage_id AS stageId,type,text,at FROM events WHERE session_id=? AND type='interaction' AND json_valid(text) AND json_extract(text,'$.kind')='approval' AND ${filter} ORDER BY id DESC LIMIT ?`;
    return this.stmt(sql).all(
      sessionId,
      query.before ?? null,
      query.before ?? null,
      query.q,
      query.q,
      query.limit + 1,
    ) as unknown as StoredEvent[];
  }
  interactionEvent(sessionId: string, id: string): StoredEvent | undefined {
    return this.stmt(
      "SELECT id,session_id AS sessionId,stage_id AS stageId,type,text,at FROM events WHERE session_id=? AND type='interaction' AND json_valid(text) AND json_extract(text,'$.id')=? ORDER BY id DESC LIMIT 1",
    ).get(sessionId, id) as unknown as StoredEvent | undefined;
  }
  interactionHistory(sessionId: string, id: string): StoredEvent[] {
    return this.stmt(
      "SELECT id,session_id AS sessionId,stage_id AS stageId,type,text,at FROM events WHERE session_id=? AND type IN ('decision','interaction_timeout','interaction_closed') AND json_valid(text) AND json_extract(text,'$.id')=? ORDER BY id",
    ).all(sessionId, id) as unknown as StoredEvent[];
  }
  recordGroupMessage(message: Incoming): void {
    const r = message.route;
    const text = [
      message.text,
      ...(message.attachments ?? []).map((a) => `[附件：${a.name}，未下载]`),
    ]
      .filter(Boolean)
      .join('\n');
    const clipped = text.length > 1000 ? text.slice(0, 1000) + '…[截断]' : text;
    this.stmt(
      'INSERT OR IGNORE INTO group_messages(account,chat,thread,message_id,sender,text,at) VALUES (?,?,?,?,?,?,?)',
    ).run(r.account, r.conversation, r.thread, message.id, r.sender, clipped, Date.now());
    this.stmt('DELETE FROM group_messages WHERE at < ?').run(Date.now() - 86400_000);
    this.stmt(
      'DELETE FROM group_messages WHERE account=? AND chat=? AND id NOT IN (SELECT id FROM group_messages WHERE account=? AND chat=? ORDER BY id DESC LIMIT 100)',
    ).run(r.account, r.conversation, r.account, r.conversation);
  }
  groupContext(
    session: Session,
    message: Incoming,
  ): { through: number; records: { sender: string; text: string; at: number }[] } {
    const r = message.route;
    const current = this.stmt(
      'SELECT id FROM group_messages WHERE account=? AND chat=? AND thread=? AND message_id=?',
    ).get(r.account, r.conversation, r.thread, message.id);
    if (!current) return { through: 0, records: [] };
    const through = Number(current.id);
    const last = this.stmt('SELECT last_id FROM group_context_cursors WHERE session_id=?').get(
      session.id,
    );
    const records = this.stmt(
      'SELECT sender,text,at FROM (SELECT id,sender,text,at FROM group_messages WHERE account=? AND chat=? AND thread=? AND id>? AND id<? AND at>? ORDER BY id DESC LIMIT 20) ORDER BY id',
    ).all(
      r.account,
      r.conversation,
      r.thread,
      Number(last?.last_id ?? 0),
      through,
      Date.now() - 86400_000,
    ) as unknown as { sender: string; text: string; at: number }[];
    return { through, records };
  }
  markGroupContext(id: string, through: number): void {
    if (through)
      this.stmt(
        'INSERT INTO group_context_cursors VALUES (?,?) ON CONFLICT(session_id) DO UPDATE SET last_id=MAX(last_id,excluded.last_id)',
      ).run(id, through);
  }
  clearGroupContext(account: string, chat: string): void {
    this.stmt('DELETE FROM group_messages WHERE account=? AND chat=?').run(account, chat);
  }
  close(): void {
    clearInterval(this.receiptCleanup);
    this.stmts.clear();
    this.stageIds.clear();
    super.close();
  }
  card(sessionId: string): SessionCardRecord | undefined {
    const row = this.stmt('SELECT data FROM session_cards WHERE session_id=?').get(sessionId);
    return row ? (JSON.parse(String(row.data)) as SessionCardRecord) : undefined;
  }
  cardById(id: string): SessionCardRecord | undefined {
    const row = this.stmt('SELECT data FROM session_cards WHERE id=?').get(id);
    return row ? (JSON.parse(String(row.data)) as SessionCardRecord) : undefined;
  }
  saveCard(card: SessionCardRecord): void {
    this.stmt('INSERT OR REPLACE INTO session_cards VALUES (?, ?, ?)').run(
      card.sessionId,
      card.id,
      JSON.stringify(card),
    );
  }
}
