import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { type AddressInfo } from 'node:net';
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { fixture, incoming, until } from './helpers.js';
import { Store } from '../src/core/store.js';
import { createDashboard } from '../src/web/server.js';
import {
  createDraftStore,
  detectWorkspaceConflicts,
  formatElapsed,
  groupNodesByWorkspace,
  shiftSelectRange,
} from '../src/web/public/workbench-extras.js';

async function dashboard(t: TestContext) {
  const f = fixture();
  const server = createDashboard(f.manager, 'test-token');
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await f.cleanup();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  async function api(
    path: string,
    data?: unknown,
    status = 200,
    method = data === undefined ? 'GET' : 'POST',
  ) {
    const r = await fetch(base + '/api' + path, {
      method,
      body: JSON.stringify(data),
      headers: { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' },
    });
    const result = await r.json();
    assert.equal(r.status, status, JSON.stringify(result).slice(0, 500));
    return result;
  }
  return { ...f, api, base };
}

test('batch actions isolate failures, validate identities and preserve session semantics', async (t) => {
  const { store, dir, api } = await dashboard(t);
  const s = store.create(incoming('').route, 'codex', dir);
  const path = '/task-nodes/batch',
    target = { sessionId: s.id };
  for (const payload of [
    { action: 'pause', targets: [] },
    { action: 'delete', targets: [target] },
    { action: 'pause', targets: [{}] },
    { action: 'cancel', targets: [{ ...target, other: true }] },
    { action: 'archive', targets: Array(101).fill(target) },
  ])
    await api(path, payload, 400);
  const missing = randomUUID();
  const result = await api(path, {
    action: 'archive',
    targets: [{ sessionId: missing }, target, target],
  });
  assert.deepEqual(result.summary, { total: 3, succeeded: 2, failed: 1 });
  assert.equal(result.results[0].id, missing);
  assert.match(result.results[0].error, /不存在/);
  assert.equal(store.get(s.id)?.status, 'closed');
  for (const action of ['resume', 'pause', 'cancel']) {
    const response = await api(path, { action, targets: [target] });
    assert.deepEqual(response.results, [{ ...target, id: s.id, ok: true }]);
    assert.equal(store.get(s.id)?.status, action === 'cancel' ? 'closed' : 'idle');
  }
});

test('pausing an active plain session interrupts once and resume clears the stop flag without replay', async (t) => {
  const { api, agent, manager, store, dir } = await dashboard(t);
  const session = store.create(incoming('').route, 'codex', dir);
  agent.handler = async ({ signal }) => {
    await new Promise<void>((resolve) =>
      signal.addEventListener('abort', () => resolve(), { once: true }),
    );
  };
  manager.submit(session.id, 'working');
  await until(() => agent.inputs.length === 1);
  const batch = (action: string) =>
    api('/task-nodes/batch', { action, targets: [{ sessionId: session.id }] });
  assert.equal((await batch('pause')).summary.succeeded, 1);
  await manager.idle();
  assert.equal(store.get(session.id)?.stopped, true);
  assert.equal((await batch('resume')).summary.succeeded, 1);
  assert.equal(store.get(session.id)?.status, 'idle');
  assert.equal(store.get(session.id)?.stopped, undefined);
  assert.equal(agent.inputs.length, 1);
});

test('batch task routes pause, reopen, resume and cancel through task controls', async (t) => {
  const { manager, store, api } = await dashboard(t);
  const node = await manager.createDashboardTask({ key: 'batch', title: 'batch' });
  const taskId = node.taskId!,
    sessionId = node.sessionId!;
  const batch = (action: string, targets: unknown[]) =>
    api('/task-nodes/batch', { action, targets });
  const paused = await batch('pause', [
    { taskId, sessionId: randomUUID() },
    { taskId },
    { sessionId },
  ]);
  assert.deepEqual(paused.summary, { total: 3, succeeded: 2, failed: 1 });
  assert.equal(store.taskRecord(taskId)?.state, 'paused');
  await batch('archive', [{ taskId }]);
  assert.equal(store.get(sessionId)?.status, 'closed');
  const resumed = await batch('resume', [{ taskId, sessionId }]);
  assert.equal(resumed.summary.failed, 0, JSON.stringify(resumed));
  assert.notEqual(store.taskRecord(taskId)?.state, 'paused');
  assert.notEqual(store.get(sessionId)?.status, 'closed');
  await batch('cancel', [{ sessionId }]);
  assert.equal(store.taskRecord(taskId)?.state, 'cancelled');
});

test('queued settings survive tool and approval updates, last revision wins, activeRun is transient', async (t) => {
  const { agent, manager, api, store, dir } = await dashboard(t);
  Object.assign(agent, {
    models: async () => [
      {
        id: 'new',
        label: 'New',
        efforts: [
          { id: 'low', label: 'Low' },
          { id: 'high', label: 'High' },
        ],
      },
    ],
  });
  const s = store.create(incoming('').route, 'codex', dir);
  s.settings = { model: 'original' };
  store.save(s);
  const path = '/sessions/' + s.id + '/settings';
  const low = { model: 'new', effort: 'low' },
    high = { model: 'new', effort: 'high' };
  const gate = Promise.withResolvers<void>();
  agent.handler = async (run) => {
    run.hooks.tool!({ id: 'a', name: '执行命令', status: 'running', input: 'private' });
    await gate.promise;
    run.hooks.tool!({ id: 'a', name: '执行命令', status: 'completed' });
    await run.hooks.ask({ kind: 'approval', title: '确认', detail: 'test' }, run.signal);
  };
  const state = async () =>
    (await api('/state')).sessions.find((item: { id: string }) => item.id === s.id);
  try {
    await manager.receive(incoming('working'));
    await until(() => !!manager.activeRun(s.id)?.tool);
    const active = (await state()).activeRun;
    assert.ok(active.startedAt > 0);
    assert.deepEqual(active, { startedAt: active.startedAt, tool: '执行命令' });
    await api(path);
    const first = await api(path, { revision: 0, settings: low });
    assert.equal(first.queued, true);
    assert.deepEqual(first.settings, s.settings);
    assert.deepEqual(first.pendingSettings.settings, low);
    await api(path, { revision: 0, settings: high }, 400);
    gate.resolve();
    await until(() => manager.interactions().length === 1);
    assert.equal((await state()).status, 'waiting');
    assert.equal((await state()).activeRun.tool, undefined);
    assert.equal((await api(path)).pendingSettings.id, first.pendingSettings.id);
    const second = await api(path, { revision: 1, settings: high });
    assert.equal(second.queued, true);
    assert.deepEqual(agent.inputs[0]?.session.settings, s.settings);
    assert.deepEqual(store.get(s.id)?.settings, s.settings);
    manager.answer(s.id, manager.interactions()[0]!.id, { allow: true });
    await manager.idle();
    assert.equal((await state()).activeRun, undefined);
    const applied = await api(path);
    assert.deepEqual(applied.settings, high);
    assert.equal(applied.revision, 2);
    assert.equal(applied.pendingSettings, undefined);
    assert.equal(applied.settingsQueueResult.id, second.pendingSettings.id);
    assert.equal(applied.settingsQueueResult.state, 'applied');
    const immediate = await api(path, { revision: 2, settings: low });
    assert.equal(immediate.queued, false);
    assert.equal(immediate.settingsQueueResult, undefined);
    const latest = store.get(s.id)!;
    latest.status = 'detached';
    store.save(latest);
    assert.match((await api(path, { revision: 3, settings: high }, 400)).error, /原生终端/);
  } finally {
    gate.resolve();
  }
});

test('persisted settings apply before the next adapter invocation', async (t) => {
  const { agent, manager, store, dir } = await dashboard(t);
  const s = store.create(incoming('').route, 'codex', dir);
  const settings = { model: 'next' };
  s.pendingSettings = { id: randomUUID(), settings, at: Date.now() };
  s.settingsRevision = 3;
  s.modelFallback = { from: 'old', model: 'fallback', at: Date.now() };
  store.save(s);
  await manager.receive(incoming('next'));
  await manager.idle();
  assert.deepEqual(agent.inputs[0]?.session.settings, settings);
  assert.equal(store.get(s.id)?.modelFallback, undefined);
  assert.equal(store.get(s.id)?.settingsQueueResult?.state, 'applied');
});

test('templates validate, notify subscribers, persist, replace and delete', async (t) => {
  const { api, store, config } = await dashboard(t);
  const path = '/task-templates';
  assert.deepEqual(await api(path), { templates: [] });
  for (const invalid of [
    { name: ' ' },
    { name: 'x'.repeat(81) },
    { name: 'a', criteria: 'a'.repeat(2001) },
    { name: 'a', instructions: 'a'.repeat(4001) },
    { name: 'a', settings: {} },
    { name: 'a', agent: 'missing' },
    { name: 'a', extra: 1 },
  ])
    await api(path, invalid, 400);
  let changes = 0;
  const unsub = store.onChange(() => changes++);
  const revision = store.writeRevision;
  const { template } = await api(
    path,
    {
      name: '  Test  ',
      workspace: 'default',
      agent: 'codex',
      settings: { model: 'abc' },
      executionPolicy: { preset: 'ask', boundary: 'read-only' },
      criteria: 'ok',
      instructions: 'do it',
    },
    201,
  );
  assert.equal(template.name, 'Test');
  assert.equal(template.executionPolicy.version, 1);
  const item = path + '/' + template.id;
  const updated = (await api(item, { name: 'Updated', instructions: 'new' }, 200, 'PUT')).template;
  assert.equal(updated.createdAt, template.createdAt);
  assert.equal(updated.workspace, undefined);
  assert.deepEqual((await api(path)).templates, [updated]);
  const reopened = new Store(config.dataDir);
  try {
    assert.deepEqual(reopened.templates.get(template.id), updated);
  } finally {
    reopened.close();
  }
  assert.deepEqual(await api(item, undefined, 200, 'DELETE'), { ok: true, id: template.id });
  await api(item, undefined, 404, 'DELETE');
  await api(item, { name: 'gone' }, 404, 'PUT');
  assert.equal(store.writeRevision, revision + 3);
  assert.equal(changes, 3);
  unsub();
  for (let i = 0; i < 100; i++) store.templates.create({ name: String(i) });
  await api(path, { name: 'overflow' }, 400);
  assert.equal(store.templates.list().length, 100);
});

test('creation routes persist instructions before execution and check template policies', async (t) => {
  const { api, store, agent } = await dashboard(t);
  const instructions = '  请保留换行\n第二行';
  const base = { agent: 'codex', workspace: 'default', instructions };
  const source = await api('/sessions', base, 201);
  assert.equal(source.instructions, instructions);
  const root = { key: 'root', title: 'Root', ...base };
  const policy = { preset: 'ask', boundary: 'read-only' };
  await api('/task-nodes', { ...root, executionPolicy: policy }, 400);
  Object.assign(agent, {
    executionCapabilities: async () => ({
      presets: ['ask'],
      boundaries: ['read-only'],
      source: 'test',
      detail: '',
    }),
  });
  const node = await api('/task-nodes', { ...root, executionPolicy: policy }, 201);
  assert.equal(store.get(node.sessionId)?.instructions, instructions);
  assert.equal(store.get(node.sessionId)?.executionPolicy?.boundary, 'read-only');
  const child = await api('/task-nodes/' + node.key + '/children', { ...root, key: 'child' }, 201);
  assert.equal(store.get(child.sessionId)?.instructions, instructions);
  const task = { ...root, key: 'legacy', sourceSessionId: source.id, objective: 'test' };
  const created = await api('/tasks', task, 201);
  assert.equal(store.get(created.sessionId)?.instructions, instructions);
  for (const [path, input] of [
    ['/sessions', base],
    ['/tasks', task],
    ['/task-nodes', root],
  ] as const)
    await api(path, { ...input, instructions: 'x'.repeat(4001) }, 400);
});

test('workspace grouping prioritizes busy roots and counts only concurrent writable runs', () => {
  const running = { workspace: '/a', status: 'running' };
  assert.deepEqual(
    [
      ...detectWorkspaceConflicts([
        running,
        { ...running, workspace: ' /a/ ' },
        { ...running, executionPolicy: { boundary: 'read-only' } },
        { ...running, status: 'idle' },
        { ...running, workspace: '/b' },
      ]),
    ],
    [['/a', 2]],
  );
  const nodes = [
    { task: { workspace: '/b' } },
    { session: running },
    { session: { workspace: '/b/' } },
    { task: { workspace: '/c' }, displayState: 'attention' },
    {},
  ];
  const groups = groupNodesByWorkspace(nodes);
  assert.deepEqual(
    groups.map((g) => g.workspace),
    ['/a', '/c', '/b', '未指定目录'],
  );
  assert.deepEqual(groups[2]?.nodes, [nodes[0], nodes[2]]);
  assert.deepEqual(shiftSelectRange(['a', 'b', 'c', 'd'], 'c', 'a'), ['a', 'b', 'c']);
  assert.deepEqual(shiftSelectRange(['a', 'b'], 'gone', 'b'), ['b']);
  assert.deepEqual(
    [12000, 180000, 4320000, -1].map((now) => formatElapsed(0, now)),
    ['12s', '3m', '1h 12m', '0s'],
  );
});

test('drafts restore, limit length, evict by access, prune and survive storage failure', () => {
  const data = new Map<string, string>();
  const storage = {
    getItem: (key: string) => data.get(key),
    setItem: (key: string, value: string) => data.set(key, value),
  };
  const drafts = createDraftStore({ storage, maxLength: 4, maxEntries: 2 });
  drafts.set('a', 'abcdef');
  drafts.set('b', 'b');
  assert.equal(drafts.get('a'), 'abcd');
  drafts.set('c', 'c');
  assert.equal(drafts.get('b'), '');
  const next = createDraftStore({ storage });
  assert.equal(next.get('a'), 'abcd');
  next.prune(['c']);
  assert.equal(next.get('a'), '');
  next.clear('c');
  assert.equal(next.get('c'), '');
  const fallback = createDraftStore({
    storage: {
      ...storage,
      setItem() {
        throw Error('quota');
      },
    },
  });
  fallback.set('a', 'saved');
  assert.equal(fallback.get('a'), 'saved');
  fallback.set('a', '');
  assert.equal(fallback.get('a'), '');
});

test('D2 controls coexist with D1 dashboard ids and the extras module is served', async (t) => {
  const { base } = await dashboard(t);
  const html = await (await fetch(base + '/work')).text();
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(ids.length, new Set(ids).size);
  for (const id of [
    'global-inbox-summary',
    'work-create-template',
    'work-create-instructions',
    'prompt',
    'sessions',
    'work-criteria',
    'settings-dialog',
  ])
    assert.ok(ids.includes(id), id);
  assert.equal(
    await (await fetch(base + '/workbench-extras.js')).text(),
    readFileSync('src/web/public/workbench-extras.js', 'utf8'),
  );
});

test(
  'built dashboard assets match the sources',
  { skip: !existsSync('dist/web/public/workbench-extras.js') },
  () => {
    const files = (dir: string) =>
      readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((f) => f.isFile())
        .map((f) => f.parentPath.slice(dir.length) + '/' + f.name)
        .sort();
    const src = 'src/web/public',
      dist = 'dist/web/public';
    assert.deepEqual(files(dist), files(src));
    for (const file of files(src))
      assert.deepEqual(readFileSync(dist + file), readFileSync(src + file), file);
  },
);
