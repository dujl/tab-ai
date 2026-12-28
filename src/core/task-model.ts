import { dashboardInstructionsSchema } from './session-instructions.js';
import { agentKindSchema } from './agent-kind.js';
import { agentSettingsSchema } from './session-settings.js';
import { reportDraftSchema } from './report-model.js';
import { z } from 'zod';
import type { AgentKind, Route } from './types.js';
export type TaskState =
  | 'provisioning'
  | 'queued'
  | 'running'
  | 'waiting'
  | 'review'
  | 'completed'
  | 'blocked'
  | 'paused'
  | 'cancelled';
export const taskStateNames: Record<TaskState, string> = {
  provisioning: '创建中',
  queued: '排队中',
  running: '执行中',
  waiting: '等待结果 / 补充',
  review: '待父任务验收',
  completed: '已完成',
  blocked: '需处理',
  paused: '已暂停',
  cancelled: '已取消',
};
export const taskResultSchema = z
  .object({
    summary: z.string().min(1).max(12000),
    artifacts: z.array(z.string().max(2000)).max(30),
    checks: z.array(z.string().max(1000)).max(30),
    issues: z.array(z.string().max(1000)).max(30),
    handoff: reportDraftSchema.optional(),
    remainingWork: z.array(z.string().max(2000)).max(30).optional(),
  })
  .strict();
export type TaskResult = z.infer<typeof taskResultSchema>;
export interface TaskRecord {
  worktree?: import('./git-workspace.js').WorktreeMetadata;
  id: string;
  rootId: string;
  parentId?: string;
  delegatedByParent?: boolean;
  sessionId?: string;
  route: Route;
  // Navigation provenance for a root task, never a task acceptance parent.
  sourceSessionId?: string;
  deferred?: boolean;
  // Existing session adopted in place; its navigation key and native history stay stable.
  originSession?: boolean;
  // A durable task record can retain interactive execution until explicitly orchestrated.
  executionMode?: 'interactive';
  instructions?: string;
  progress?: {
    summary: string;
    at: number;
    lessons?: z.infer<typeof reportDraftSchema>['lessons'];
  };
  key: string;
  title: string;
  titleRevision?: number;
  objective: string;
  criteria: string;
  context: string;
  agent: AgentKind;
  workspace: string;
  sourceWorkspace?: string;
  dependencies: string[];
  // One-time scheduling barrier. Only jobs already in the branch at submission count.
  startAfterJobs?: string[];
  state: TaskState;
  revision: number;
  result?: TaskResult;
  // Scheduler completion stops automatic work. Only an explicit user decision
  // on this delivery revision allows the root to leave the workbench.
  userAcceptance?: { revision: number; at: number; source: 'dashboard' | 'chat' };
  acceptance?: import('./task-acceptance.js').TaskAcceptanceRecord;
  acceptanceReworks?: { epoch: string; count: number };
  goalStartedWork?: boolean;
  // A legacy follow-up has already run. Wait for fresh input before advancing.
  followUpAnswered?: boolean;
  questionTimedOut?: boolean;
  goalStalls?: { epoch: string; count: number };
  advancement?: {
    fingerprint: string;
    jobId: string;
    attempts: number;
    stalled: number;
    lastEvidence?: string;
    state: 'queued' | 'running' | 'passed' | 'blocked';
    reason?: string;
  };
  link?: string;
  waitingForUser?: boolean;
  error?: string;
  failure?: import('./task-failure.js').TaskFailure;
  recoveries?: import('./task-failure.js').TaskRecoveryAttempt[];
  diagnosticInputs?: { text: string; at: number; key?: string }[];
  // Lifetime count retained for diagnostics and legacy databases, not a dispatch limit.
  autoTurns: number;
  automaticTurns?: number;
  createdAt: number;
  updatedAt: number;
  /** Explicit task actions which need not produce a transcript entry. */
  lastActionAt?: number;
}
export function needsUserAcceptance(task: TaskRecord): boolean {
  return (
    !task.parentId && task.state === 'completed' && task.userAcceptance?.revision !== task.revision
  );
}

export function taskStatusName(task: TaskRecord): string {
  return needsUserAcceptance(task) ? '待用户验收' : taskStateNames[task.state];
}

export const AUTOMATIC_TASK_TURN_LIMIT = 40;
// Legacy explicit prefix, still recognized by the versioned rework endpoint.
export function isTaskFollowUp(text: string): boolean {
  return /^\s*追问[：:]\s*\S/u.test(text);
}
export const LEGACY_TASK_TURN_LIMIT_ERROR = '自动执行已达到 40 轮上限，请人工检查任务范围。';

export type TaskJobKind =
  | 'initial'
  | 'user'
  | 'resume'
  | 'report'
  | 'progress'
  | 'failure'
  | 'rework'
  | 'acceptance'
  | 'advancement'
  | 'control'
  | 'question'
  | 'other';

export interface TaskJobDelivery {
  childId: string;
  kind: 'report' | 'progress' | 'failure';
  version: string;
}

export interface TaskJob {
  kind?: TaskJobKind;
  delivery?: TaskJobDelivery;
  questionBatch?: string;
  followUp?: boolean;
  acceptance?: import('./task-acceptance.js').AcceptanceJob;
  advancement?: { fingerprint: string; stageId?: string; revision: number };
  outcome?: 'failed' | 'interrupted' | 'completed' | 'timed-out';
  supersededBy?: string;
  // Selected by the user to run next, without changing its creation time.
  priority?: boolean;
  // Original scheduler slot (timestamp, SQLite rowid), swapped on reorder.
  queueOrder?: [number, number];
  queueRevision?: number;
  // The first job represents the shared native turn. Each input keeps its own receipt.
  mergedInto?: string;
  // The first user message on a deferred task also carries its launch instructions.
  userText?: string;
  objectiveFromMessage?: boolean;
  recoveryId?: string;
  recoveryTarget?: {
    sessionId: string;
    stageId?: string;
    revision: number;
    callerId: string;
    callerStageId?: string;
  };
  control?: {
    kind: 'child_failed';
    childId: string;
    failureId: string;
    parentStageId?: string;
    childStageId?: string;
    childRevision?: number;
  };
  entry?: {
    id: string;
    version: number;
    once?: boolean;
    stage?: string | null;
    binding?: string;
    sender?: string;
  };
  id: string;
  taskId: string;
  key: string;
  text: string;
  state: 'pending' | 'running' | 'done' | 'interrupted' | 'cancelled' | 'held';
  holdReason?: 'automatic_budget' | 'legacy_turn_limit';
  origin?: 'user';
  at: number;
  inputReports?: { taskId: string; reportId: string; version: number; taskRevision: number }[];
  parentReport?: {
    sessionId: string;
    kind: 'report' | 'progress';
    version: number;
    evidenceEventId: number;
  };
}

// Older rows encode the source child and delivery version in the idempotency key.
export function taskJobDelivery(job: TaskJob): TaskJobDelivery | undefined {
  if (job.delivery) return job.delivery;
  if (job.kind && !['report', 'progress', 'failure'].includes(job.kind)) return;
  const [, childId, kind, version] =
    /^([a-f0-9-]{36}):([^:]+):([^:]+)(?::[^:]+)?$/.exec(job.key) ?? [];
  if (childId && version && (kind === 'report' || kind === 'progress' || kind === 'failure'))
    return { childId, kind, version };
}

// A legacy automatic delivery must not suppress a later explicit request.
export function requestedTaskJobDelivery(job: TaskJob): TaskJobDelivery | undefined {
  if (!job.delivery && !/:requested(?:-[^:]*)?$/.test(job.key)) return;
  return taskJobDelivery(job);
}

export function inferTaskJobKind(job: TaskJob): TaskJobKind {
  if (job.kind) return job.kind;
  if (job.acceptance) return 'acceptance';
  if (job.advancement) return 'advancement';
  if (job.control) return 'control';
  if (job.questionBatch) return 'question';
  const delivery = taskJobDelivery(job);
  if (delivery) return delivery.kind;
  if (job.key === `${job.taskId}:initial`) return 'initial';
  if (job.key?.startsWith(`${job.taskId}:user:`)) return 'user';
  if (job.key?.startsWith(`${job.taskId}:resume:`)) return 'resume';
  if (job.key?.startsWith(`${job.taskId}:rework:`)) return 'rework';
  if (job.key?.startsWith(`${job.taskId}:questions:`)) return 'question';
  if (job.key?.startsWith(`${job.taskId}:after-acceptance:`)) return 'advancement';
  // Acceptance and control jobs are queued on the parent under the child's ID.
  if (/^[^:]+:acceptance:/.test(job.key)) return 'acceptance';
  if (/^[^:]+:control:/.test(job.key)) return 'control';
  return 'other';
}

export function isInitialJob(job: TaskJob): boolean {
  return inferTaskJobKind(job) === 'initial';
}

export function isUserInputJob(job: TaskJob): boolean {
  const kind = inferTaskJobKind(job);
  return kind === 'user' || kind === 'resume';
}

export function isUserMessageJob(job: TaskJob): boolean {
  return inferTaskJobKind(job) === 'user';
}

export interface TaskBoard {
  current: TaskView;
  root: TaskView;
  tasks: TaskView[];
}
// Read-only queue information for cards and the Dashboard, never persisted on a task.
export interface TaskView extends TaskRecord {
  presentation?: import('./task-status.js').TaskPresentation;
  heldJobs: number;
}
export const childStartModeSchema = z.enum(['parallel', 'queued']);
export const childTaskSchema = z
  .object({
    key: z
      .string()
      .regex(/^[a-zA-Z0-9_-]{1,64}$/)
      .describe('Stable idempotency key; reuse when retrying the same creation.'),
    title: z.string().min(1).max(60),
    objective: z.string().max(16000),
    criteria: z.string().min(1).max(4000),
    context: z.string().max(16000).default(''),
    agent: agentKindSchema.optional(),
    settings: agentSettingsSchema.optional(),
    workspace: z
      .string()
      .min(1)
      .max(4096)
      .optional()
      .describe(
        'Optional target directory or configured workspace alias; defaults to direct parent workspace.',
      ),
    instructions: z.string().max(16000).optional(),
    workspaceMode: z
      .enum(['shared', 'worktree'])
      .default('shared')
      .describe(
        'New children inherit the direct parent workspace unless workspace is explicitly specified. Select worktree for an isolated Git branch.',
      ),
    dependencies: z.array(z.string().uuid()).max(12).default([]),
    startMode: childStartModeSchema
      .optional()
      .describe(
        '默认 parallel 并行执行。queued 等父任务当前轮和分支中已有的运行、排队工作结束，不要求验收。需要前置成果时使用 dependencies。',
      ),
    start: z.boolean().default(true).describe('false 只建立子任务，等待用户后续输入再执行。'),
  })
  .strict();
export type ChildTaskInput = z.infer<typeof childTaskSchema>;
export const rootTaskSchema = z
  .object({
    sourceSessionId: z.string().uuid(),
    workspaceMode: z.enum(['shared', 'worktree']).optional(),
    instructions: dashboardInstructionsSchema.optional(),
    key: z.string().min(1).max(200),
    title: z.string().min(1).max(60),
    objective: z.string().min(1).max(16000),
    criteria: z.string().max(4000).default('按用户目标完成并给出可核验的结果'),
    agent: agentKindSchema.optional(),
    workspace: z.string().min(1).max(4096).optional(),
  })
  .strict();
