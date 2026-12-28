import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { createDashboard } from '../src/web/server.js';
import { chooseAction, confirmAction } from '../src/web/public/action-dialog.js';
import { buildSessionTree } from '../src/web/public/dashboard.js';
import {
  buildArchiveDialogSpec,
  describeArchiveImpact,
  workRoots,
} from '../src/web/public/work-navigation.js';
import { fixture, incoming } from './helpers.js';

async function tree(t: TestContext) {
  const f = fixture();
  t.after(() => f.cleanup());
  const { manager, store } = f;
  const parent = store.create(incoming('').route, 'codex', f.dir);
  manager.tasks.adoptSession(parent.id);
  const add = (id: string, key: string) => manager.createChildSession(id, { key, title: key });
  const child = await add(parent.id, 'child');
  const grandchild = await add(child.id, 'grandchild');
  return { manager, store, parent, child, grandchild, add };
}

test('close accepts legacy bodies and validates cascade before closing any session', async (t) => {
  const { manager, store, parent, child, grandchild } = await tree(t);
  const server = createDashboard(manager, 'token');
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise<void>((resolve) => server.close(() => resolve())));
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  const close = async (body?: string, status = 200) => {
    const response = await fetch(`${base}/api/sessions/${parent.id}/close`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
      body,
    });
    const result = await response.json();
    assert.equal(response.status, status, JSON.stringify(result));
    return result;
  };
  assert.deepEqual(await close('{', 400), { error: '请求体不是有效 JSON', code: 'invalid_json' });
  assert.equal((await close(' '.repeat(300_001), 413)).code, 'payload_too_large');
  for (const body of ['{"cascade":1}', '{"cascade":true,"extra":true}', 'null']) {
    assert.ok((await close(body, 400)).error);
  }
  assert.equal(store.get(parent.id)?.status, 'idle');
  for (const body of [undefined, '  \n ', '{}', '{"cascade":false}']) {
    assert.deepEqual(await close(body), { ok: true });
    assert.equal(store.get(parent.id)?.status, 'closed');
    assert.equal(store.get(child.id)?.status, 'idle');
    manager.openSession(parent.id);
  }
  assert.deepEqual(await close('{"cascade":true}'), {
    ok: true,
    closed: [parent.id, child.id, grandchild.id],
    alreadyClosed: [],
    skipped: [],
  });
});

test('cascade closes nested sessions without closing or reporting finished siblings', async (t) => {
  const { manager, store, parent, child, grandchild, add } = await tree(t);
  const done = await add(parent.id, 'done');
  const cancelled = await add(parent.id, 'cancelled');
  for (const [s, state] of [
    [done, 'completed'],
    [cancelled, 'cancelled'],
  ] as const)
    store.saveTask({ ...manager.tasks.forSession(s.id)!, state });
  const before = store.lastEventId(done.id);
  const reports = store.reports.list(done.id, 20);
  const ids = [parent.id, child.id, grandchild.id];
  assert.deepEqual(manager.closeSessionTree(parent.id), {
    ok: true,
    closed: ids,
    alreadyClosed: [],
    skipped: [],
  });
  await manager.idle();
  for (const id of ids) assert.equal(store.get(id)?.status, 'closed');
  assert.equal(store.get(done.id)?.status, 'idle');
  assert.equal(store.get(cancelled.id)?.status, 'idle');
  assert.equal(manager.tasks.forSession(done.id)?.state, 'completed');
  assert.equal(store.lastEventId(done.id), before);
  assert.deepEqual(store.reports.list(done.id, 20), reports);
});

test('cascade on a closed parent reaches grandchildren through closed children and is idempotent', async (t) => {
  const { manager, store, parent, child, grandchild } = await tree(t);
  const snapshot = () => ({
    sessions: store.list(),
    tasks: manager.tasks.snapshot(),
    taskNodes: manager.taskCatalog(),
  });
  manager.closeSession(parent.id);
  manager.closeSession(child.id);
  const before = snapshot();
  assert.equal(workRoots(buildSessionTree(before), new Set(), '').length, 1);
  assert.deepEqual(
    describeArchiveImpact(before, parent.id).closable.map((task) => task.sessionId),
    [grandchild.id],
  );
  assert.deepEqual(manager.closeSessionTree(parent.id), {
    ok: true,
    closed: [grandchild.id],
    alreadyClosed: [parent.id, child.id],
    skipped: [],
  });
  const after = snapshot();
  assert.equal(workRoots(buildSessionTree(after), new Set(), '').length, 0);
  assert.equal(describeArchiveImpact(after, parent.id).total, 0);
  assert.deepEqual(manager.closeSessionTree(parent.id), {
    ok: true,
    closed: [],
    alreadyClosed: [parent.id, child.id, grandchild.id],
    skipped: [],
  });
});

test('a relay lock on the parent prevents any cascade', async (t) => {
  const { manager, store, parent, child, grandchild } = await tree(t);
  t.mock.method(manager.relay, 'locked', (id: string) => id === parent.id);
  assert.throws(() => manager.closeSessionTree(parent.id), /交接/);
  for (const { id } of [parent, child, grandchild]) assert.equal(store.get(id)?.status, 'idle');
});

test('a detached target rejects the whole request, but detached and unprovisioned children are skipped individually', async (t) => {
  const { manager, store, parent, child, grandchild } = await tree(t);
  assert.throws(() => manager.closeSessionTree(randomUUID()), /会话不存在/);
  store.save({ ...store.get(parent.id)!, status: 'detached' });
  assert.throws(() => manager.closeSessionTree(parent.id), /原生终端/);
  assert.equal(store.get(child.id)?.status, 'idle');
  assert.equal(store.get(grandchild.id)?.status, 'idle');
  store.save({ ...store.get(parent.id)!, status: 'idle' });
  store.save({ ...store.get(child.id)!, status: 'detached' });
  const pending = {
    ...manager.tasks.forSession(grandchild.id)!,
    id: randomUUID(),
    key: randomUUID(),
    title: '准备中',
    sessionId: undefined,
    state: 'provisioning' as const,
  };
  store.saveTask(pending);
  const result = manager.closeSessionTree(parent.id);
  assert.deepEqual(result.closed, [parent.id, grandchild.id]);
  assert.equal(store.get(child.id)?.status, 'detached');
  assert.equal(store.get(grandchild.id)?.status, 'closed');
  assert.deepEqual(result.skipped, [
    {
      sessionId: child.id,
      taskId: child.taskId,
      title: 'child',
      reason: '会话在原生终端中，请先退出终端并交回。',
    },
    { taskId: pending.id, title: pending.title, reason: '子任务尚未建立会话' },
  ]);
});

test('leaves, unknown sessions and historical descendants need no archive confirmation', () => {
  const state = {
    tasks: [
      { id: 'p', sessionId: 'parent' },
      { id: 'c', parentId: 'p', sessionId: 'child', state: 'completed' },
      { id: 'x', parentId: 'p', state: 'cancelled' },
      { id: 'y', parentId: 'p', sessionId: 'closed', state: 'paused' },
      { id: 'z', parentId: 'p', state: 'blocked' },
    ],
    sessions: [
      { id: 'child', status: 'idle' },
      { id: 'closed', status: 'closed' },
    ],
    taskNodes: [{ taskId: 'z', presentation: { state: 'archived' } }],
  };
  for (const id of ['parent', 'child', 'unknown'])
    assert.deepEqual(describeArchiveImpact(state, id), {
      total: 0,
      closable: [],
      running: 0,
      attention: 0,
      detached: [],
      noSession: [],
      titles: [],
    });
});

test('archive impact follows nested tasks, tolerates cycles and explains both choices', () => {
  const review = { id: 'a', sessionId: 'review', parentId: 'p', state: 'review', title: '验收' };
  const running = { id: 'b', sessionId: 'running', parentId: 'p', title: '构建' };
  const detached = { id: 'c', sessionId: 'detached', parentId: 'p', title: '调试' };
  const nested = { id: 'd', sessionId: 'nested', parentId: 'a', title: '检查' };
  const pending = { id: 'e', parentId: 'b', title: '准备' };
  const state = {
    tasks: [review, running, detached, nested, pending, { id: 'p', parentId: 'd' }],
    sessions: [
      { id: 'review', status: 'idle' },
      { id: 'running', status: 'running' },
      { id: 'detached', status: 'detached' },
      { id: 'nested', status: 'waiting' },
    ],
    taskNodes: [
      { sessionId: 'parent', taskId: 'p' },
      { sessionId: 'nested', presentation: { state: 'active' } },
    ],
  };
  const impact = describeArchiveImpact(state, 'parent');
  assert.deepEqual(impact, {
    total: 5,
    closable: [review, running, nested],
    running: 2,
    attention: 2,
    detached: [detached],
    noSession: [pending],
    titles: ['验收', '构建', '调试', '检查'],
  });
  const open = buildArchiveDialogSpec(impact);
  assert.equal(open.title, '归档任务及子任务');
  assert.equal(open.primary, '一并归档（共 4 项）');
  assert.equal(open.secondary, '仅归档当前任务');
  assert.match(open.detail, /仅归档当前任务.*活跃列表/);
  const closed = buildArchiveDialogSpec(impact, { parentClosed: true });
  assert.equal(closed.title, '归档剩余子任务');
  assert.equal(closed.primary, '归档剩余子任务（3）');
  assert.equal(closed.secondary, '');
  for (const { detail } of [open, closed]) {
    assert.match(detail, /5 个子任务未结束.*运行中 2 项.*待验收或待处理 2 项.*原生终端中 1 项/);
    assert.match(detail, /验收.*构建.*调试.*检查.*等 5 项/);
    assert.match(detail, /退出原生终端并交回/);
    assert.match(detail, /尚未建立会话/);
  }
  const only = buildArchiveDialogSpec(
    describeArchiveImpact({ ...state, tasks: [detached] }, 'parent'),
  );
  assert.equal(only.primary, '仅归档当前任务');
  assert.equal(only.secondary, '');
});

test('in-page choices reset labels and require a fresh choice before each confirmation', async () => {
  const secondary = { hidden: true, textContent: '' };
  const cancel = { textContent: '取消' };
  const fields = {
    h2: { textContent: '' },
    p: { textContent: '' },
    '.primary': { textContent: '' },
    '#action-secondary': secondary,
    '[value="cancel"]': cancel,
  };
  const dialog = new (class extends EventTarget {
    open = false;
    returnValue = '';
    querySelector(key: keyof typeof fields) {
      return fields[key];
    }
    showModal() {
      this.open = true;
    }
    close(value?: string) {
      if (value !== undefined) this.returnValue = value;
      this.open = false;
      this.dispatchEvent(new Event('close'));
    }
  })();
  const spec = {
    title: '归档任务及子任务',
    detail: '详情',
    primary: '一并归档',
    secondary: '仅归档当前任务',
    cancel: '返回',
  };
  for (const [value, expected] of [
    ['confirm', 'primary'],
    ['secondary', 'secondary'],
    [undefined, 'cancel'],
    ['cancel', 'cancel'],
  ] as const) {
    const result = chooseAction(spec, dialog);
    assert.ok(dialog.open);
    assert.equal(fields.h2.textContent, spec.title);
    assert.equal(fields.p.textContent, spec.detail);
    assert.equal(fields['.primary'].textContent, spec.primary);
    assert.equal(secondary.hidden, false);
    assert.equal(secondary.textContent, spec.secondary);
    assert.equal(cancel.textContent, '返回');
    dialog.close(value);
    assert.equal(await result, expected);
    assert.equal(secondary.hidden, true);
    assert.equal(cancel.textContent, '取消');
  }
  secondary.hidden = false;
  const result = confirmAction('发送', '继续？', dialog);
  assert.equal(secondary.hidden, true);
  dialog.close('confirm');
  assert.equal(await result, true);
});
