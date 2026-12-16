import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildSessionTree, filterSessionTree } from '../src/web/public/dashboard.js';
import { historyTree, isHistory, workRoots } from '../src/web/public/work-navigation.js';

function fixture() {
  function task(id: string, createdAt: number, parentId?: string, state = 'completed') {
    return { id, title: id, parentId, state, createdAt, revision: 1, route: { platform: 'local' } };
  }
  return buildSessionTree({
    tasks: [
      { ...task('archive', 1), userAcceptance: { revision: 1, at: 55 } },
      task('later', 32, 'archive'),
      task('earlier', 10, 'archive'),
      task('grandchild', 50, 'earlier'),
      task('pending-acceptance', 90),
      task('working', 101, 'pending-acceptance', 'running'),
      task('cancelled-leaf', 22, 'working', 'cancelled'),
      task('active-sibling', 102, 'pending-acceptance', 'running'),
      task('active-alone', 110, undefined, 'running'),
      { ...task('old-decision', 75), userAcceptance: { revision: 0, at: 76 } },
    ],
  });
}

test('history keeps each branch together and counts only archived rows, never live ancestors', () => {
  const tree = fixture();
  const { roots, entries, count } = historyTree(tree);
  assert.equal(count, 5);
  assert.deepEqual(
    roots.map((n) => n.title),
    ['archive', 'pending-acceptance'],
  );
  assert.equal(entries.get('task:archive').stamp, 55);
  assert.equal(entries.get('task:archive').count, 4);
  assert.deepEqual(
    entries.get('task:archive').children.map((n: { title: string }) => n.title),
    ['earlier', 'later'],
  );
  assert.equal(entries.get('task:earlier').children[0].title, 'grandchild');
  assert.equal(entries.get('task:pending-acceptance').stamp, 22);
  assert.equal(entries.get('task:pending-acceptance').count, 1);
  assert.equal(entries.get('task:pending-acceptance').included, false);
  assert.equal(entries.get('task:working').included, false);
  assert.equal(entries.get('task:cancelled-leaf').included, true);
  assert.equal(entries.has('task:active-sibling'), false);
  assert.equal(entries.has('task:old-decision'), false);
  assert.equal(isHistory(tree.nodes.get('task:pending-acceptance')), false);
  assert.equal(tree.nodes.get('task:pending-acceptance').children.length, 2);
  assert.ok(workRoots(tree, new Set(), '').some((n) => n.title === 'pending-acceptance'));
});

test('history search retains only the matching path without counting nonmatching parents', () => {
  const tree = fixture();
  const { matches } = filterSessionTree(tree, { query: 'grandchild' });
  const { roots, entries, count } = historyTree(tree, matches);
  assert.equal(count, 1);
  assert.equal(roots.length, 1);
  assert.equal(entries.size, 3);
  assert.equal(entries.get('task:archive').included, false);
  assert.equal(entries.get('task:earlier').included, false);
  assert.equal(entries.get('task:grandchild').included, true);
  assert.equal(entries.has('task:later'), false);
  assert.equal(historyTree(tree, new Set(['task:active-alone'])).roots.length, 0);
  assert.equal(
    historyTree(tree, new Set(['task:archive'])).entries.get('task:archive').children.length,
    0,
  );
  assert.equal(historyTree(tree).count, 5);
});

test('closed conversations and orphaned records remain reachable without unrelated open siblings', () => {
  const session = (id: string, status: string, parentSessionId?: string) => ({
    id,
    title: id,
    status,
    parentSessionId,
    route: { platform: 'local', account: 'dashboard', sender: 'local' },
  });
  const tree = buildSessionTree({
    sessions: [
      session('open', 'idle'),
      session('archived', 'closed', 'open'),
      session('other', 'idle', 'open'),
      session('orphan', 'closed', 'missing'),
    ],
  });
  const { entries, roots, count } = historyTree(tree);
  assert.equal(count, 2);
  assert.equal(roots.length, 2);
  assert.equal(entries.get('session:open').children[0].key, 'session:archived');
  assert.equal(entries.has('session:other'), false);
  assert.equal(entries.get('session:orphan').included, true);
});

test('closed tasks omitted by an old server remain searchable alongside accepted deliveries', async () => {
  const { taskDisplayState, taskDisplayLabel } = await import('../src/web/public/workbench.js');
  const route = { platform: 'local', account: 'dashboard', sender: 'local' };
  const tree = buildSessionTree({
    sessions: [{ id: 's', title: '更新工程版本号', status: 'closed', route, taskId: 'x' }],
    tasks: [
      {
        id: 'x',
        sessionId: 's',
        title: '更新工程版本号',
        state: 'paused',
        route,
        revision: 1,
        createdAt: 1,
      },
    ],
  });
  const n = tree.roots[0];
  n.record = { goalState: 'paused', presentation: { state: 'paused', history: false } };
  n.displayState = taskDisplayState(n, false);
  assert.equal(n.displayState, 'archived');
  assert.equal(taskDisplayLabel(n), '已归档');
  assert.equal(isHistory(n), true);
  const { matches } = filterSessionTree(tree, { query: '版本号', displayState: 'archived' });
  assert.equal(historyTree(tree, matches).count, 1);
  assert.equal(workRoots(tree, new Set(), '').length, 0);
  assert.equal(workRoots(tree, new Set([n.key]), n.key).length, 0);
  assert.equal(filterSessionTree(tree, { displayState: 'paused' }).matches.size, 0);
  n.record.presentation.state = 'closed';
  assert.equal(taskDisplayState(n, false), 'archived');
  n.record.presentation.state = 'paused';
  n.session.status = 'idle';
  n.displayState = taskDisplayState(n, false);
  assert.equal(taskDisplayLabel(n), '已暂停');
  assert.equal(filterSessionTree(tree, { displayState: 'archived' }).matches.size, 0);
  n.displayState = taskDisplayState(n, false);
  assert.equal(n.displayState, 'paused');
  assert.equal(historyTree(tree).count, 0);
  assert.equal(workRoots(tree, new Set(), '').length, 1);
});

test('archive is a separate filter and only live branches retain archived ancestors in the work list', async () => {
  const { taskDisplayLabel, taskDisplayState } = await import('../src/web/public/workbench.js');
  const tree = fixture();
  const root = tree.nodes.get('task:archive');
  const child = tree.nodes.get('task:later');
  root.session = { status: 'closed' };
  child.session = { status: 'closed' };
  root.displayState = taskDisplayState(root);
  child.displayState = taskDisplayState(child);
  assert.equal(taskDisplayLabel(root), '已归档');
  assert.equal(filterSessionTree(tree, { displayState: 'completed' }).matches.size, 0);
  assert.equal(filterSessionTree(tree, { displayState: 'archived' }).matches.size, 2);
  const hidden = new Set<string>();
  assert.ok(!workRoots(tree, new Set(), '', hidden).includes(root));
  assert.ok(hidden.has(child.key));
  child.session.status = 'idle';
  child.task.state = 'running';
  child.displayState = 'active';
  assert.ok(workRoots(tree, new Set(), '').includes(root));
  assert.equal(historyTree(tree).entries.get(root.key).included, true);
  assert.equal(historyTree(tree).entries.has(child.key), false);
});
