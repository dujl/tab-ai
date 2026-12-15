import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  taskAcceptanceText,
  acceptanceNeedsUser,
  taskDisplayState,
} from '../src/web/public/workbench.js';
import {
  acceptanceRetries,
  buildSessionTree,
  pendingReviews,
  reviewBlocker,
  taskInbox,
} from '../src/web/public/dashboard.js';
import { isHistory } from '../src/web/public/work-navigation.js';

test('automatic queued and running acceptance shows named progress without requiring user action', () => {
  const queued = { acceptance: { state: 'queued', revision: 1 } };
  const running = { acceptance: { state: 'running', revision: 1 } };
  assert.match(taskAcceptanceText(queued), /验收已排队/);
  assert.match(taskAcceptanceText(running), /主 Agent 验收中/);
  assert.equal(acceptanceNeedsUser(queued), false);
  assert.equal(acceptanceNeedsUser(running), false);
});
test('only exhausted acceptance or stalled continuation asks for user attention', () => {
  assert.equal(acceptanceNeedsUser({ acceptance: { state: 'blocked', retryable: true } }), false);
  assert.equal(acceptanceNeedsUser({ acceptance: { state: 'blocked', retryable: false } }), true);
  assert.equal(acceptanceNeedsUser({ advancement: { state: 'blocked' } }), true);
  assert.equal(taskAcceptanceText({ state: 'completed', advancement: { state: 'queued' } }), '');
});

test('a warning without a projected task state keeps the running task out of history', () => {
  const warning = { extended: false };
  const node = {
    record: { goalState: 'review', presentation: { warning } },
    session: { status: 'running' },
    task: { state: 'review' },
  };
  assert.equal(taskDisplayState(node), 'attention');
  assert.equal(isHistory(node), false);
  warning.extended = true;
  assert.equal(taskDisplayState(node), 'active');
  assert.equal(isHistory(node), false);
});

const delivery = () => ({
  key: 'task:diagnostic',
  task: {
    id: 'diagnostic',
    sessionId: 's',
    revision: 1,
    state: 'completed',
    title: '运行诊断 TRAE CLI',
    result: { summary: 'TAB_AI_RUNTIME_OK' },
  },
  record: { goalState: 'completed' },
  session: { id: 's', status: 'idle' },
});
test('review opens on results even for a legacy completed task and yields to live approvals and execution', () => {
  const n = delivery(),
    tree = { nodes: new Map([[n.key, n]]) };
  const entry = taskInbox(tree).attention[0]!;
  assert.equal(entry.tab, 'results');
  assert.equal(entry.label, '待你验收');
  assert.equal(taskDisplayState(n), 'attention');
  assert.equal(reviewBlocker(n), '');
  n.session.status = 'running';
  assert.equal(taskInbox(tree).attention.length, 0);
  assert.equal(taskDisplayState(n), 'active');
  n.session.status = 'waiting';
  const inbox = taskInbox(tree, [{ sessionId: 's', kind: 'approval' }]);
  assert.equal(inbox.attention.length, 1);
  assert.equal(inbox.attention[0]?.tab, 'records');
  assert.match(reviewBlocker(n), /审批/);
});
test('only an explicitly confirmed delivery can submit after a service update, once and for the same revision', () => {
  const n = delivery(),
    tree = { nodes: new Map([[n.key, n]]) };
  const q = pendingReviews(),
    calls: number[] = [];
  const poll = (enabled = true) =>
    q.sync(tree, { rootTaskAcceptance: enabled }, (task: { revision: number }) =>
      calls.push(task.revision),
    );
  poll();
  assert.deepEqual(calls, []);
  q.confirm(n.task);
  poll(false);
  assert.equal(q.has(n.task.id), true);
  assert.equal(isHistory(n), false);
  q.cancel(n.task.id);
  poll();
  q.confirm(n.task);
  q.clear();
  poll();
  q.confirm(n.task);
  n.task.revision++;
  poll();
  q.confirm(n.task);
  n.task.result.summary = '交付已更新';
  poll();
  q.confirm(n.task);
  n.session.status = 'running';
  poll();
  n.session.status = 'idle';
  poll();
  q.confirm(n.task);
  n.task.sessionId = 'other';
  poll();
  n.task.sessionId = 's';
  poll();
  assert.deepEqual(calls, []);
  q.confirm(n.task);
  poll(false);
  poll();
  poll();
  assert.deepEqual(calls, [2]);
  assert.equal(q.has(n.task.id), false);
});

test('blocked grandchildren appear once and retry only through the direct parent, with revision and attempt guards', () => {
  const tasks = ['root', 'parent', 'one', 'two', 'running'].map((id, i) => ({
    id,
    title: id,
    sessionId: id,
    rootId: 'root',
    parentId: i > 1 ? 'parent' : i === 1 ? 'root' : undefined,
    state: i > 1 ? 'review' : 'waiting',
    revision: 1,
    acceptance:
      i > 1
        ? {
            revision: 1,
            jobId: id + '-job',
            state: i === 4 ? 'running' : 'blocked',
            retryable: false,
          }
        : undefined,
  }));
  const tree = buildSessionTree({
    tasks,
    sessions: tasks.map((t) => ({ id: t.id, status: 'idle' })),
  });
  const root = tree.nodes.get('task:root')!,
    parent = tree.nodes.get('task:parent')!,
    first = tree.nodes.get('task:one')!;
  assert.equal(taskInbox(tree).attention.length, 2);
  const groups = acceptanceRetries(tree, root);
  assert.equal(groups.length, 1);
  assert.equal(groups[0]!.parent, parent);
  assert.equal(groups[0]!.items.length, 2);
  assert.deepEqual(acceptanceRetries(tree, first)[0]?.items, [
    { id: 'one', revision: 1, jobId: 'one-job' },
  ]);
  first.task.acceptance.state = 'waiting_parent';
  first.task.acceptance.retryable = true;
  assert.equal(acceptanceRetries(tree, parent)[0]?.items.length, 1);
  assert.equal(taskInbox(tree).attention.length, 1);
});
