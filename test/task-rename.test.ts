import assert from 'node:assert/strict';
import { test } from 'node:test';
import { fixture, incoming, until } from './helpers.js';
import { createDashboard } from '../src/web/server.js';
import { Store } from '../src/core/store.js';

test('rename updates the task, session and search together without disturbing the branch or acceptance', async (t) => {
  const f = fixture();
  const server = createDashboard(f.manager, 'secret');
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await f.cleanup();
  });
  const url =
    'http://127.0.0.1:' + (server.address() as { port: number }).port + '/api/task-nodes/';
  const post = (path: string, data: unknown, token = 'secret') =>
    fetch(url + path, {
      method: 'POST',
      headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
      body: JSON.stringify(data),
    });
  const root = await f.manager.createDashboardTask({
    key: 'root',
    title: '原主任务',
    objective: '验证目标',
  });
  const child = await f.manager.createDashboardTask(
    { key: 'child', title: '原子任务', objective: '整理材料' },
    root.key,
  );
  const before = f.store.taskRecord(root.taskId!)!;
  const rename = (title: string, token?: string) =>
    post(child.key + '/rename', { title, expectedTitle: child.title }, token);
  assert.equal((await rename('越权', 'invalid')).status, 401);
  for (const name of ['   ', '长'.repeat(61), 'a\x00b'])
    assert.equal((await rename(name)).status, 400);
  assert.ok((await rename('  逐帧比对   第二批  ')).ok);
  assert.equal((await rename('旧窗口覆盖')).status, 400);
  const title = '逐帧比对 第二批';
  assert.equal(f.store.get(child.sessionId!)?.title, title);
  assert.equal(f.store.taskRecord(child.taskId!)?.title, title);
  assert.deepEqual(f.store.taskRecord(root.taskId!), before);
  assert.equal(f.manager.taskCatalog().find((n) => n.key === child.key)?.parentKey, root.key);
  const search = await (await post('search', { query: title })).json();
  assert.equal(search.hits[0].key, child.key);
  assert.equal(search.hits[0].source, 'title');
  const completed = await f.manager.createDashboardTask({
    key: 'delivered',
    title: '交付',
    objective: '检查',
  });
  const report = f.manager.tasks.report(completed.sessionId!, {
    summary: '结果',
    artifacts: [],
    checks: ['通过'],
    issues: [],
  });
  const accepted = f.manager.tasks.acceptRoot(report.id, report.revision, 'dashboard');
  f.manager.renameDashboardTask(completed.key, '归档记录', completed.title);
  const renamed = f.store.taskRecord(report.id)!;
  assert.deepEqual(renamed.userAcceptance, accepted.userAcceptance);
  assert.equal(renamed.revision, accepted.revision);
  assert.equal(renamed.state, accepted.state);
  assert.equal(renamed.objective, accepted.objective);
  assert.deepEqual(renamed.result, accepted.result);
  assert.equal(f.agent.inputs.length, 0);
});

test('a rename during a native turn survives stale saves and a restart', async (t) => {
  const f = fixture(),
    gate = Promise.withResolvers<void>();
  t.after(async () => {
    gate.resolve();
    await f.cleanup();
  });
  f.agent.handler = async (run) => {
    run.hooks.nativeId('stable-native');
    await gate.promise;
    run.hooks.text('结果');
  };
  const root = await f.manager.createDashboardTask({
    key: 'busy',
    title: '原任务',
    objective: '执行',
    start: true,
  });
  await until(() => f.store.get(root.sessionId!)?.nativeId === 'stable-native');
  const snapshot = f.store.taskRecord(root.taskId!)!;
  f.manager.renameDashboardTask(root.key, '新标题', root.title);
  f.manager.renameDashboardTask(root.key, '视频去重', '新标题');
  f.store.saveTask(snapshot);
  gate.resolve();
  await f.manager.idle();
  assert.equal(f.store.get(root.sessionId!)?.nativeId, 'stable-native');
  assert.equal(f.store.get(root.sessionId!)?.title, '视频去重');
  assert.equal(f.agent.inputs.length, 1);
  const reopened = new Store(f.config.dataDir);
  try {
    assert.equal(reopened.taskRecord(root.taskId!)?.title, '视频去重');
    assert.equal(reopened.get(root.sessionId!)?.title, '视频去重');
  } finally {
    reopened.close();
  }
});

test('interactive and adopted tasks keep the same title across chat and web edits', async (t) => {
  const f = fixture();
  t.after(() => f.cleanup());
  f.store.enableEmptyTaskModel();
  const s = f.store.create(incoming('').route, 'codex', f.dir);
  const node = f.manager.taskCatalog().find((n) => n.sessionId === s.id)!;
  f.manager.renameDashboardTask(node.key, '资料整理', node.title);
  assert.equal(f.store.taskRecord(s.id)?.title, '资料整理');
  f.manager.tasks.adoptSession(s.id);
  await f.manager.receive(incoming('/tab rename 日常整理'));
  assert.equal(f.store.taskRecord(s.id)?.title, '日常整理');
  assert.equal(f.store.get(s.id)?.title, '日常整理');
  assert.equal(f.manager.taskCatalog().find((n) => n.key === node.key)?.title, '日常整理');
  assert.equal(f.agent.inputs.length, 0);
});
