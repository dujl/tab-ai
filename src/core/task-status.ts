import type { TurnWarning } from './turn-deadline.js';
import type { TaskCatalogEntry } from './task-catalog.js';
import { isUserMessageJob, type TaskRecord, type TaskJob } from './task-model.js';
import { isQueuedMessage } from './task-queue.js';
import type { Interaction, Session } from './types.js';

export const taskLabels = {
  ready: '待开始',
  active: '进行中',
  attention: '待我处理',
  paused: '已暂停',
  completed: '已完成',
  archived: '已归档',
} as const;
type State = keyof typeof taskLabels;
type Action =
  'request' | 'review' | 'retryReview' | 'initial' | 'held' | 'recover' | 'dependency' | 'silence';
export interface TaskPresentation {
  state: State;
  label: string;
  detail: string;
  action?: Action;
  history: boolean;
  descendantActions: number;
  warning?: TurnWarning;
  queuedMessages?: number;
  queuedJobs: number;
  runningJobs: number;
  activeChildren: number;
}

export function statusText(p: TaskPresentation | { state?: undefined; warning: TurnWarning }) {
  // The CLI can still be connected to a server exposing only the warning.
  if (!p.state)
    return p.warning.extended ? '进行中 · 已延长等待，进展未确认' : '待我处理 · 进展未确认';
  if (p.state === 'archived') return p.label;
  return [p.label, p.detail, p.descendantActions ? '下级待处理 ' + p.descendantActions : '']
    .filter(Boolean)
    .join(' · ');
}

function recoveryDetail(session: Session, failure: TaskRecord['failure']) {
  if (failure?.kind === 'model') {
    const selected =
      session.settings &&
      !session.modelFallback &&
      (failure.code === 'inherited_model_variant' ||
        (failure.settingsRevision === undefined
          ? session.settings.model !== failure.model
          : (session.settingsRevision ?? 0) > failure.settingsRevision));
    if (!selected) return '模型不可用，请更换模型';
    return failure.effects === 'unknown' ? '模型已选择，请核对上轮结果' : '模型已选择，可继续任务';
  }
  if (failure?.kind === 'auth') return '登录或授权异常，请检查配置';
  if (failure?.effects === 'unknown') return '上轮结果未确认，请核对后继续';
  return session.status === 'interrupted' ? '执行中断，请核对进度后继续' : '核对上轮异常并恢复';
}

// A read-only projection. Only live jobs count as work, never a cached
// advancement marker. Navigation links do not create scheduling dependencies.
export function projectTaskStatus(
  entries: TaskCatalogEntry[],
  sessions: Session[],
  tasks: TaskRecord[],
  jobs: TaskJob[],
  interactions: Interaction[],
  now = Date.now(),
  options: {
    canRetry?: (parent: TaskRecord, child: TaskRecord) => boolean;
    retrying?: (failureId: string) => boolean;
    autoReview?: boolean;
    waitingForParent?: (sid: string) => boolean;
    warning?: (id: string) => TurnWarning | undefined;
  } = {},
) {
  const bySession = new Map(sessions.map((s) => [s.id, s]));
  const byId = new Map(tasks.map((t) => [t.id, t]));
  const nodes = new Map(entries.filter((n) => n.taskId).map((n) => [n.taskId!, n]));
  const children = new Map<string, TaskCatalogEntry[]>();
  for (const t of tasks) {
    const n = nodes.get(t.id);
    if (!n || !t.parentId || byId.get(t.parentId)?.rootId !== t.rootId) continue;
    const list = children.get(t.parentId) ?? [];
    list.push(n);
    children.set(t.parentId, list);
  }
  const live = new Map<string, TaskJob[]>();
  for (const j of jobs) {
    if (!['running', 'pending', 'held'].includes(j.state)) continue;
    const list = live.get(j.taskId) ?? [];
    list.push(j);
    live.set(j.taskId, list);
  }
  const requests = new Map<string, Interaction[]>();
  for (const r of interactions) {
    if (r.expiresAt != null && r.expiresAt <= now) continue;
    const list = requests.get(r.sessionId) ?? [];
    list.push(r);
    requests.set(r.sessionId, list);
  }
  for (const n of entries) delete n.presentation;
  const visiting = new Set<string>();
  function resolve(n: TaskCatalogEntry): TaskPresentation {
    if (n.presentation) return n.presentation;
    const t = n.taskId ? byId.get(n.taskId) : undefined;
    const s = n.sessionId ? bySession.get(n.sessionId) : undefined;
    const goal = n.goalState;
    const work = t ? (live.get(t.id) ?? []) : [];
    let descendantActions = 0,
      activeChildren = 0;
    function view(state: State, detail = '', action?: Action): TaskPresentation {
      return {
        state,
        label: taskLabels[state],
        detail,
        action,
        descendantActions,
        activeChildren,
        queuedMessages: work.filter(isQueuedMessage).length,
        queuedJobs: work.filter((j) => j.state === 'pending').length,
        runningJobs: work.filter((j) => j.state === 'running' && !j.mergedInto).length,
        history: state === 'completed' || state === 'archived' || s?.status === 'closed',
      };
    }
    if (visiting.has(n.key)) return view('paused', '任务关系需要核对');
    visiting.add(n.key);
    const sub = t ? (children.get(t.id) ?? []).map(resolve) : [];
    for (const c of sub) descendantActions += c.descendantActions + Number(!!c.action);
    // Closed sessions are projected as archived only after this pass.
    // A cancelled child is terminal, but never contributes to completed counts.
    const open = sub.filter((c) => c.state !== 'completed' && c.state !== 'archived');
    activeChildren = open.filter((c) => c.state === 'active').length;
    const parent = t?.parentId ? byId.get(t.parentId) : undefined;
    const parentSession = parent?.sessionId ? bySession.get(parent.sessionId) : undefined;
    const a = t?.acceptance?.revision === t?.revision ? t?.acceptance : undefined;
    const waiting = s ? (requests.get(s.id) ?? []) : [];
    function choose(): TaskPresentation {
      // A parent may stop independently of queued descendants. Do not claim
      // those jobs are advancing while the scheduler is unable to start them.
      if (goal === 'cancelled') return view('archived');
      if (goal === 'completed') return view('completed', t && !t.parentId ? '已验收' : '');
      if (waiting.length && s && !['closed', 'detached'].includes(s.status)) {
        const approvals = waiting.filter((r) => r.kind === 'approval').length;
        return view(
          'attention',
          [
            approvals ? '待审批 ' + approvals : '',
            waiting.length > approvals ? '待回答 ' + (waiting.length - approvals) : '',
          ]
            .filter(Boolean)
            .join(' · '),
          'request',
        );
      }
      if (s?.status === 'detached') return view('paused', '终端接管中，交回会话后可继续');
      if (s && options.waitingForParent?.(s.id)) return view('active', '等待父任务回答');
      if (work.some((j) => j.questionBatch && j.state === 'running'))
        return view('active', '正在协调子任务');
      if (s?.status === 'waiting')
        return view(
          work.some((j) => j.state === 'running') ? 'active' : 'paused',
          '正在核对交互结果',
        );
      const warning = s?.status === 'running' && options.warning?.(s.id);
      if (warning)
        return {
          ...(warning.extended
            ? view('active', '已延长等待，进展未确认')
            : view('attention', '进展未确认', 'silence')),
          warning,
        };
      // A closing conversation may still have a worker unwinding. Keep the
      // task's scheduler state intact and never count closure as completion.
      const closed = s?.status === 'closed';
      if (
        !closed &&
        (s?.status === 'running' || s?.operation || work.some((j) => j.state === 'running'))
      )
        return view(
          'active',
          goal === 'user_review'
            ? '交付正在收尾'
            : s?.operation
              ? '正在整理上下文'
              : a?.state === 'rework'
                ? '正在返工'
                : '正在执行',
        );
      const held = work.some((j) => j.state === 'held');
      const queued = work.filter(
        (j) => j.state === 'pending' && (!j.advancement || j.advancement.revision === t?.revision),
      );
      if (
        goal === 'user_review' &&
        !held &&
        !queued.length &&
        !open.length &&
        t?.result &&
        t.revision &&
        s
      )
        return view('attention', '待用户验收', 'review');
      if (closed) return view('paused');
      if (goal === 'paused' || s?.stopped)
        return view('paused', s?.stopped ? '已手动停止' : '已暂停自动执行');
      if (t?.state === 'blocked' && t.failure && options.retrying?.(t.failure.id))
        return view('active', '正在自动恢复');
      if (s?.pendingInitialTask && s.status === 'idle')
        return view('attention', '确认首条要求并开始', 'initial');
      if (
        t?.state === 'blocked' &&
        s &&
        t.executionMode !== 'interactive' &&
        !queued.some((j) => j.recoveryId)
      )
        return view('attention', recoveryDetail(s, t.failure), 'recover');
      if (held && s && t?.executionMode !== 'interactive' && t?.state !== 'completed')
        return view('attention', '核对暂存工作', 'held');
      if (!queued.length && (s?.status === 'error' || s?.status === 'interrupted'))
        return view(
          'attention',
          s.status === 'error'
            ? '上轮执行出错，核对记录后可发送消息继续'
            : '上轮意外中断，核对进度后可发送消息继续',
          'recover',
        );
      if (goal === 'review') {
        if (parent?.deferred) return view('paused', '等待启动父任务');
        if (options.autoReview === false) return view('paused', '等待父任务验收');
        if (a?.state === 'blocked' && !a.retryable) {
          if (
            a.retryable === false &&
            a.jobId &&
            parentSession &&
            parent &&
            t &&
            s?.status === 'idle' &&
            (options.canRetry?.(parent, t) ?? true)
          )
            return view('attention', '子任务验收受阻', 'retryReview');
          return view('paused', '验收受阻，请核对父任务');
        }
        if (
          !parent ||
          !parentSession ||
          ['paused', 'blocked', 'cancelled'].includes(parent.state) ||
          parentSession.stopped ||
          ['closed', 'detached', 'waiting', 'interrupted', 'error'].includes(
            parentSession.status,
          ) ||
          requests.has(parentSession.id)
        )
          return view('paused', '等待父任务恢复验收');
        const review = (live.get(parent.id) ?? []).find(
          (j) =>
            j.id === a?.jobId &&
            j.acceptance?.revision === t?.revision &&
            j.acceptance?.taskId === t?.id &&
            j.state !== 'held',
        );
        if (review)
          return view('active', review.state === 'running' ? '父任务正在验收' : '父任务验收已排队');
        if (a?.state === 'waiting_report') return view('active', '正在准备交付报告');
        if (a && (a.state === 'waiting_parent' || a.state === 'stale' || a.retryable))
          return view('active', '等待父任务自动验收');
        return view('paused', '等待父任务验收');
      }
      if (t?.questionTimedOut && !queued.some(isUserMessageJob))
        return view('paused', '提问已超时，请发送回答后继续');
      if (queued.length && t) {
        const seen = new Set<string>();
        for (
          let ancestor = parent;
          ancestor && !seen.has(ancestor.id);
          ancestor = ancestor.parentId ? byId.get(ancestor.parentId) : undefined
        ) {
          seen.add(ancestor.id);
          if (ancestor.state === 'paused' || ancestor.state === 'cancelled')
            return view('paused', '等待上级任务恢复');
        }
        for (const id of t.dependencies ?? []) {
          const dependency = byId.get(id);
          if (!dependency || dependency.state === 'cancelled')
            return s && parentSession
              ? view('attention', '前置任务已失效，需调整计划', 'dependency')
              : view('paused', '前置任务已失效');
          if (dependency.state !== 'completed') {
            const target = nodes.get(id);
            return view(
              target && resolve(target).state === 'active' ? 'active' : 'paused',
              '等待前置任务「' + dependency.title + '」',
            );
          }
        }
        return view(
          'active',
          queued.some((j) => j.recoveryId) ? '正在准备恢复执行' : '已排队，等待执行',
        );
      }
      if (activeChildren) return view('active', '等待 ' + activeChildren + ' 个子任务');
      if (open.length)
        return descendantActions
          ? view('active', '等待子任务处理')
          : view('paused', '等待子任务继续');
      if (t?.followUpAnswered) return view('paused', '已收到追问，尚未重新交付');
      if (goal === 'provisioning') return view('active', '正在创建任务');
      if (
        t?.deferred ||
        (!n.lastUserAt &&
          !s?.nativeId &&
          !t?.goalStartedWork &&
          (goal === 'needs_goal' || (s?.creationKey && !t?.progress && !t?.revision)))
      )
        return view('ready', '补充要求后开始');
      if (goal === 'user_review') return view('paused', '交付尚未就绪，请核对工作记录');
      if (t?.advancement?.state === 'queued' && !work.length)
        return view('paused', '上轮已结束，当前没有排队工作');
      return view(
        'paused',
        t?.advancement?.state === 'blocked' ? '需核对后续计划' : '本轮已结束，可继续补充要求',
      );
    }
    n.presentation = choose();
    visiting.delete(n.key);
    return n.presentation;
  }
  for (const n of entries) resolve(n);
  // Resolve dependencies and review eligibility from actual outcomes first.
  // Archiving only changes the final display, never a child's acceptance.
  for (const n of entries) {
    if (!n.sessionId || bySession.get(n.sessionId)?.status !== 'closed' || !n.presentation)
      continue;
    n.presentation = {
      ...n.presentation,
      state: 'archived',
      label: taskLabels.archived,
      detail: '',
      history: true,
    };
  }
}
