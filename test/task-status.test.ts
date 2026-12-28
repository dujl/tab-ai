import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, incoming } from './helpers.js';
import { larkSessionCard } from '../src/channels/lark-session-card.js';
import { taskCatalog } from '../src/core/task-catalog.js';
import { projectTaskStatus } from '../src/core/task-status.js';
import type { TaskRecord, TaskJob } from '../src/core/task-model.js';
import type { Session, Interaction } from '../src/core/types.js';
import { taskInbox, buildSessionTree } from '../src/web/public/dashboard.js';
import { isHistory } from '../src/web/public/work-navigation.js';
import { taskDisplayState } from '../src/web/public/workbench.js';

const task = (id: string, state = 'waiting', parentId?: string) =>
  ({
    id,
    sessionId: id,
    rootId: 'root',
    parentId,
    state,
    title: id,
    objective: id,
    revision: 1,
    dependencies: [],
    createdAt: 1,
    updatedAt: 2,
  }) as TaskRecord;
const session = (id: string, status = 'idle') =>
  ({ id, status, taskId: id, route: incoming('', 'alice', id).route }) as Session;
const job = (taskId: string, state: string) => ({ taskId, id: taskId + '-job', state }) as TaskJob;
function sample(
  tasks: TaskRecord[],
  sessions: Session[],
  jobs: TaskJob[] = [],
  interactions: Interaction[] = [],
  now = 10,
  options: Parameters<typeof projectTaskStatus>[6] = {},
) {
  const nodes = taskCatalog(sessions, tasks);
  projectTaskStatus(nodes, sessions, tasks, jobs, interactions, now, options);
  const tree = buildSessionTree({ tasks, sessions });
  for (const record of nodes) tree.nodes.get(record.key).record = record;
  const inbox = taskInbox(tree, interactions, now);
  for (const n of tree.nodes.values()) {
    n.displayState = taskDisplayState(
      n,
      inbox.attention.some((e: any) => e.node === n),
    );
    assert.equal(
      n.displayState,
      n.task?.state === 'cancelled' ? 'cancelled' : n.record.presentation.state,
    );
    assert.equal(
      n.displayState === 'attention' ||
        (n.displayState === 'archived' && n.record.presentation.action === 'review'),
      inbox.attention.some((e: any) => e.node === n),
    );
  }
  return { inbox, tree, get: (id = 'root') => nodes.find((n) => n.id === id)!.presentation! };
}
test('no execution or active dependency means paused, not a phantom queue or approval', () => {
  const t = task('root'),
    s = session('root');
  t.advancement = { jobId: 'root-job', state: 'queued' } as TaskRecord['advancement'];
  assert.equal(sample([t], [s], [job('root', 'done')]).get().state, 'paused');
  assert.equal(sample([t], [s], [job('root', 'pending')]).get().state, 'active');
  assert.equal(sample([t], [s], [job('root', 'held')]).get().action, 'held');
  t.executionMode = 'interactive';
  assert.equal(sample([t], [s]).get().state, 'paused');
  t.objective = '';
  assert.equal(sample([t], [s]).get().state, 'ready');
  s.pendingInitialTask = '确认';
  assert.equal(sample([t], [s]).get().action, 'initial');
});
test('grandchild approval counts once, expires even before session catches up, ancestors follow actual activity', () => {
  const tasks = [
    task('root'),
    task('middle', 'waiting', 'root'),
    task('child', 'running', 'middle'),
  ];
  const sessions = [session('root'), session('middle'), session('child', 'waiting')];
  const req = [
    {
      id: 'request',
      sessionId: 'child',
      kind: 'approval',
      createdAt: 1,
      expiresAt: 20,
    } as Interaction,
  ];
  const live = sample(tasks, sessions, [], req);
  assert.equal(live.inbox.attention.length, 1);
  assert.equal(live.get().state, 'active');
  assert.equal(live.get().descendantActions, 1);
  assert.equal(live.get('middle').descendantActions, 1);
  assert.equal(live.get('child').action, 'request');
  assert.equal(live.inbox.branches.get('task:root').requests.length, 1);
  const expired = sample(tasks, sessions, [], req, 20);
  assert.equal(expired.inbox.attention.length, 0);
  assert.equal(expired.get().descendantActions, 0);
  assert.equal(expired.get('child').state, 'paused');
  assert.equal(expired.get().state, 'paused');
  const draining = sample(tasks, sessions, [job('child', 'running')], req, 20);
  assert.equal(draining.get('child').state, 'active');
  assert.equal(draining.inbox.attention.length, 0);
  sessions[2]!.status = 'running';
  assert.equal(sample(tasks, sessions).get().state, 'active');
});
test('waiting for parent review has no user action until an actionable retry exists', () => {
  const root = task('root'),
    child = task('child', 'review', 'root'),
    sessions = [session('root'), session('child')];
  const read = () => sample([root, child], sessions).get('child');
  assert.equal(read().state, 'paused');
  child.acceptance = { revision: 1, state: 'waiting_parent' } as TaskRecord['acceptance'];
  assert.equal(read().state, 'active');
  child.acceptance!.state = 'blocked';
  child.acceptance!.retryable = false;
  assert.equal(read().state, 'paused');
  child.acceptance!.jobId = 'review';
  assert.equal(read().action, 'retryReview');
  const blocked = sample([root, child], sessions, [], [], 10, { canRetry: () => false });
  assert.equal(blocked.inbox.attention.length, 0);
  assert.equal(blocked.get('child').state, 'paused');
  child.acceptance!.revision = 0;
  assert.equal(read().state, 'paused');
});
test('closed unfinished child stays in history without completing the parent, stale delivery, followup and cancellation never imply success', () => {
  const root = task('root', 'completed'),
    child = task('child', 'paused', 'root');
  const sessions = [session('root'), session('child', 'closed')];
  root.result = { summary: 'test', artifacts: [], checks: [], issues: [] };
  const before = sample([root, child], sessions);
  assert.equal(isHistory(before.tree.nodes.get('task:child')), true);
  assert.equal(before.get('child').state, 'archived');
  assert.equal(before.get('child').history, true);
  assert.equal(before.get().action, undefined);
  assert.equal(before.get().history, false);
  child.state = 'completed';
  root.userAcceptance = { revision: 0, at: 1, source: 'dashboard' };
  assert.equal(sample([root, child], sessions).get().action, 'review');
  root.userAcceptance.revision = 1;
  assert.equal(sample([root, child], sessions).get().history, true);
  root.state = 'waiting';
  root.followUpAnswered = true;
  assert.equal(sample([root, child], sessions).get().state, 'paused');
  root.state = 'cancelled';
  assert.equal(sample([root, child], sessions).get().state, 'archived');
});
test('cancelled prerequisite cannot leave a downstream job apparently running', () => {
  const child = task('child', 'queued', 'root');
  child.dependencies = ['dep'];
  const x = sample(
    [task('root'), task('dep', 'cancelled', 'root'), child],
    [session('root'), session('dep'), session('child')],
    [job('child', 'pending')],
  );
  assert.equal(x.get('child').action, 'dependency');
  assert.equal(x.inbox.attention.length, 1);
  assert.equal(x.get().state, 'active');
  assert.equal(x.get().descendantActions, 1);
});
test('dashboard, branch descriptions and session card board use the same projection', async () => {
  const f = fixture();
  try {
    const s = f.store.create(incoming('').route, 'codex', f.dir);
    const t = f.manager.tasks.adoptSession(s.id);
    t.objective = '核对版本';
    t.state = 'waiting';
    f.store.saveTask(t);
    const node = f.manager.taskCatalog().find((n) => n.taskId === t.id)!;
    assert.equal(node.presentation?.label, '已暂停');
    assert.deepEqual(f.manager.tasks.board(s.id)?.current.presentation, node.presentation);
    assert.match(f.manager.tasks.describe(t), /已暂停/);
    assert.match(f.manager.tasks.describeBranch(s.id), /已暂停/);
  } finally {
    await f.cleanup();
  }
});

test('scheduled recovery and paused ancestors never create a misleading manual action or live queue', () => {
  const t = task('root', 'blocked'),
    s = session('root', 'error');
  t.failure = { id: 'f' } as TaskRecord['failure'];
  const retrying = sample([t], [s], [], [], 10, { retrying: (id) => id === 'f' });
  assert.equal(retrying.get().state, 'active');
  assert.equal(retrying.inbox.attention.length, 0);
  assert.equal(sample([t], [s]).get().action, 'recover');
  t.failure!.kind = 'model';
  assert.match(sample([t], [s]).get().detail, /更换模型/);
  t.failure!.settingsRevision = 1;
  s.settings = { model: 'available' };
  s.settingsRevision = 2;
  assert.match(sample([t], [s]).get().detail, /可继续任务/);
  t.failure!.effects = 'unknown';
  assert.match(sample([t], [s]).get().detail, /核对上轮结果/);
  t.failure!.kind = 'auth';
  assert.match(sample([t], [s]).get().detail, /授权/);
  const tree = sample(
    [task('root', 'paused'), task('child', 'queued', 'root')],
    [session('root'), session('child')],
    [job('child', 'pending')],
  );
  assert.equal(tree.get('child').state, 'paused');
});

test('closing a task preserves its scheduler pause and history, reopening does not restart it', async () => {
  const f = fixture();
  try {
    const s = f.store.create(incoming('').route, 'codex', f.dir);
    const t = f.manager.tasks.adoptSession(s.id);
    t.title = '更新工程版本号';
    t.objective = '更新工程版本号';
    t.state = 'waiting';
    f.store.saveTask(t);
    const status = () => f.manager.taskCatalog().find((n) => n.taskId === t.id)!.presentation!;
    f.manager.closeSession(s.id);
    assert.equal(f.store.get(s.id)!.status, 'closed');
    assert.equal(f.store.taskRecord(t.id)!.state, 'paused');
    assert.equal(status().label, '已归档');
    assert.equal(status().detail, '');
    assert.equal(status().history, true);
    assert.equal(status().action, undefined);
    assert.match(f.manager.tasks.describe(f.store.taskRecord(t.id)!), /已归档/);
    f.manager.openSession(s.id);
    assert.equal(status().label, '已暂停');
    assert.equal(status().history, false);
    assert.equal(status().state, 'paused');
    assert.equal(f.agent.inputs.length, 0);
  } finally {
    await f.cleanup();
  }
});

test('closed tasks take precedence over a draining worker, including interactive history', () => {
  const t = task('root', 'paused');
  const s = session('root', 'closed');
  const draining = sample([t], [s], [job('root', 'running')]);
  assert.equal(draining.get().state, 'archived');
  assert.equal(draining.get().history, true);
  t.executionMode = 'interactive';
  t.state = 'waiting';
  const migrated = sample([t], [s]);
  assert.equal(migrated.get().state, 'archived');
  assert.equal(migrated.get().history, true);
  assert.equal(migrated.inbox.attention.length, 0);
});

test('archiving never changes an accepted, cancelled or pending-review outcome', () => {
  const s = session('root', 'closed');
  const t = task('root', 'completed');
  t.result = { summary: 'done', artifacts: [], checks: [], issues: [] };
  const review = sample([t], [s]);
  assert.equal(review.get().state, 'archived');
  assert.equal(review.get().action, 'review');
  assert.equal(review.inbox.attention.length, 1);
  t.userAcceptance = { revision: 1, at: 1, source: 'dashboard' };
  const accepted = sample([t], [s]).get();
  assert.equal(accepted.state, 'archived');
  assert.equal(t.state, 'completed');
  s.status = 'idle';
  const restored = sample([t], [s]).get();
  assert.equal(restored.state, 'completed');
  assert.equal(restored.history, true);
  t.state = 'cancelled';
  s.status = 'closed';
  const cancelled = sample([t], [s]).get();
  assert.equal(cancelled.state, 'archived');
  assert.equal(t.state, 'cancelled');
  s.status = 'idle';
  assert.equal(sample([t], [s]).get().state, 'archived');
});

test('unexpected failures need attention once, manual stops and real retries do not', () => {
  const t = task('root');
  t.executionMode = 'interactive';
  for (const status of ['error', 'interrupted']) {
    const s = session('root', status);
    const failure = sample([t], [s]);
    assert.equal(failure.get().state, 'attention');
    assert.equal(failure.get().action, 'recover');
    assert.match(failure.get().detail, /出错|中断/);
    assert.equal(failure.inbox.attention.length, 1);
    const queued = sample([t], [s], [job('root', 'pending')]);
    assert.equal(queued.get().state, 'active');
    assert.equal(queued.inbox.attention.length, 0);
    s.stopped = true;
    const stopped = sample([t], [s]);
    assert.equal(stopped.get().state, 'paused');
    assert.equal(stopped.inbox.attention.length, 0);
  }
});

test('cancellation is terminal in history even with an open session or a stale request', async () => {
  const { composerState, taskRecoveryState } = await import('../src/web/public/workbench.js');
  const { workRoots, historyTree } = await import('../src/web/public/work-navigation.js');
  const t = task('root', 'cancelled');
  for (const status of ['idle', 'closed']) {
    const s = session('root', status);
    const x = sample([t], [s], [], [{ sessionId: s.id, kind: 'approval' } as Interaction]);
    assert.equal(x.get().state, 'archived');
    assert.equal(x.get().history, true);
    assert.equal(x.inbox.attention.length, 0);
    assert.equal(historyTree(x.tree).count, 1);
    assert.equal(workRoots(x.tree, new Set(), '').length, 0);
    assert.equal(taskRecoveryState(s, t).canResume, false);
    assert.equal(composerState(s, t).disabled, true);
    assert.doesNotMatch(composerState(s, t).hint, /取消归档/);
  }
  const f = fixture();
  try {
    const s = f.store.create(incoming('').route, 'codex', f.dir);
    const current = f.manager.tasks.adoptSession(s.id);
    f.manager.tasks.cancel(current.id);
    const cardText = () =>
      JSON.stringify(
        larkSessionCard({
          session: f.store.get(s.id)!,
          card: { id: 'card', sessionId: s.id, delivery: 'sent', revision: 1, view: 'status' },
          active: false,
          current: true,
          events: [],
          taskBoard: f.manager.tasks.board(s.id)!,
        }),
      );
    assert.match(cardText(), /已归档/);
    assert.doesNotMatch(cardText(), /归档任务|取消归档|task-resume/);
    f.manager.closeSession(s.id);
    assert.doesNotMatch(cardText(), /取消归档|打开 \/ 恢复|task-resume/);
    assert.throws(() => f.manager.openSession(s.id), /已取消/);
    assert.equal(f.store.get(s.id)?.status, 'closed');
    assert.equal(f.store.taskRecord(current.id)?.state, 'cancelled');
    assert.equal(f.agent.inputs.length, 0);
  } finally {
    await f.cleanup();
  }
});
