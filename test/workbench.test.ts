import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, incoming, until } from './helpers.js';
import { createDashboard } from '../src/web/server.js';
import type { Session } from '../src/core/types.js';

const models = [
  { id: 'analyst', provider: 'local', label: 'Analyst', efforts: [{ id: 'high', label: '高' }] },
  { id: 'fast', label: 'Fast', efforts: [] },
];
const settings = { model: 'analyst', effort: 'high' };
test('workbench and draft catalogs share local authentication, no session created by preview', async () => {
  const f = fixture(),
    server = createDashboard(f.manager, 'token');
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  try {
    for (const [path, kind] of [
      ['/work', 'text/html'],
      ['/workbench.css', 'text/css'],
      ['/workbench.js', 'text/javascript'],
      ['/history-search.js', 'text/javascript'],
      ['/theme.js', 'text/javascript'],
      ['/work-navigation.js', 'text/javascript'],
      ['/work-settings.js', 'text/javascript'],
    ] as const) {
      const res = await fetch(base + path);
      assert.equal(res.status, 200);
      assert.ok(res.headers.get('content-type')?.startsWith(kind));
    }
    const url = base + '/api/task-nodes/models';
    const init = { method: 'POST', body: JSON.stringify({ agent: 'codex', workspace: 'default' }) };
    const headers = { 'Content-Type': 'application/json', Authorization: 'Bearer token' };
    assert.equal((await fetch(url, init)).status, 401);
    let probe: Session | undefined;
    Object.assign(f.agent, {
      async models(s: Session) {
        probe = s;
        return models;
      },
    });
    const result = await fetch(url, { ...init, headers });
    assert.equal(result.status, 200);
    assert.deepEqual(await result.json(), { models });
    assert.equal(probe?.workspace, f.dir);
    assert.equal(probe?.nativeId, undefined);
    assert.equal(
      (
        await fetch(url, {
          ...init,
          headers,
          body: JSON.stringify({ agent: 'codex', workspace: 'unknown-preset' }),
        })
      ).status,
      400,
    );
    assert.equal(f.store.list().length, 0);
    assert.equal(f.store.taskRecords().length, 0);
    assert.equal(f.agent.inputs.length, 0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await f.cleanup();
  }
});
test('first turn uses validated settings and child overrides preserve the parent and IM routing', async () => {
  const f = fixture();
  try {
    Object.assign(f.agent, {
      async models() {
        return models;
      },
    });
    const src = f.store.create(incoming('').route, 'codex', f.dir);
    const input = {
      key: 'work',
      title: '订单校验',
      objective: '测试订单校验',
      agent: 'codex',
      start: true,
      settings,
      sourceSessionId: src.id,
    };
    const root = await f.manager.createDashboardTask(input);
    await until(() => f.agent.inputs.length === 1);
    await f.manager.idle();
    assert.deepEqual(f.agent.inputs[0]?.session.settings, { ...settings, provider: 'local' });
    assert.equal(f.store.get(root.sessionId!)?.settingsRevision, 1);
    assert.equal(root.route.account, src.route.account);
    const child = await f.manager.createDashboardTask(
      { key: 'child', title: '复核', agent: 'claude', settings: { model: 'fast' } },
      root.key,
    );
    assert.deepEqual(f.store.get(child.sessionId!)?.settings, { model: 'fast' });
    assert.equal(child.route.account, src.route.account);
    assert.equal(child.agent, 'claude');
    assert.deepEqual(f.store.get(root.sessionId!)?.settings, { ...settings, provider: 'local' });
    assert.equal((await f.manager.createDashboardTask(input)).key, root.key);
    assert.equal(f.store.taskRecords().length, 2);
    assert.equal(f.agent.inputs.length, 1);
  } finally {
    await f.cleanup();
  }
});
test('a Lark user can extend a workbench branch, then continue the same leaf from either end', async () => {
  const f = fixture();
  try {
    const chat = incoming('', 'alice', '');
    const source = f.store.create(chat.route, 'codex', f.dir);
    const root = await f.manager.createDashboardTask({
      key: 'order',
      title: '订单上线',
      sourceSessionId: source.id,
    });
    const branch = await f.manager.createDashboardTask(
      { key: 'verify', title: '回归验证', agent: 'claude' },
      root.key,
    );
    const sibling = await f.manager.createDashboardTask(
      { key: 'service', title: '接口改造' },
      root.key,
    );
    await f.manager.receive({ ...incoming('/tab new'), route: branch.route });
    const leaf = f.store.taskRecords().find((t) => t.parentId === branch.taskId)!;
    assert.ok(leaf);
    assert.equal(leaf.rootId, root.taskId);
    assert.equal(leaf.deferred, true);
    assert.equal(f.agent.inputs.length, 0);
    assert.equal(new Set(f.store.taskRecords().map((t) => t.route.thread)).size, 4);

    await f.manager.receive({ ...incoming('/tab tasks'), route: branch.route });
    const branchList = f.channel.sent.at(-1)!.text;
    assert.ok(branchList.includes(leaf.id));
    assert.ok(!branchList.includes(sibling.taskId!));
    await f.manager.receive(incoming(`/tab task-to ${leaf.id} 验证重复扣款`, 'alice', ''));
    await until(() => f.agent.inputs.length === 1);
    await f.manager.idle();
    const native = f.store.get(leaf.sessionId!)!.nativeId;
    assert.ok(native);
    f.manager.submit(leaf.sessionId!, '补充并发用例');
    await until(() => f.agent.inputs.length === 2);
    await f.manager.idle();
    assert.ok(f.agent.inputs.every((run) => run.session.id === leaf.sessionId));
    assert.equal(f.agent.inputs[1]!.session.nativeId, native);
    assert.equal(f.store.current(chat.route)!.id, source.id);
    assert.equal(f.store.taskRecords().length, 4);
  } finally {
    await f.cleanup();
  }
});
test('Lark can run a sibling while a workbench turn is active, but input for the same node waits', async () => {
  const f = fixture();
  const gate = Promise.withResolvers<void>();
  f.agent.handler = async (run) => {
    run.hooks.nativeId('native-' + run.session.id);
    if (run.text.includes('工作台修改接口')) await gate.promise;
    run.hooks.text('已处理');
  };
  try {
    const source = f.store.create(incoming('', 'alice', '').route, 'codex', f.dir);
    const root = await f.manager.createDashboardTask({
      key: 'release',
      title: '订单上线',
      sourceSessionId: source.id,
    });
    const api = await f.manager.createDashboardTask({ key: 'api', title: '接口改造' }, root.key);
    const tests = await f.manager.createDashboardTask(
      { key: 'tests', title: '回归验证' },
      root.key,
    );
    f.manager.submit(api.sessionId!, '工作台修改接口');
    await until(() => f.agent.inputs.length === 1);
    await f.manager.receive(incoming(`/tab task-to ${api.taskId} 聊天补充幂等要求`, 'alice', ''));
    await f.manager.receive(incoming(`/tab task-to ${tests.taskId} 聊天准备回归`, 'alice', ''));
    await until(() =>
      f.store.taskJobs().some((j) => j.taskId === tests.taskId && j.state === 'done'),
    );
    const apiJobs = f.store.taskJobs().filter((j) => j.taskId === api.taskId);
    assert.ok(apiJobs.some((j) => j.state === 'running'));
    assert.ok(apiJobs.some((j) => j.state === 'pending' && j.text === '聊天补充幂等要求'));
    gate.resolve();
    await until(() => f.agent.inputs.length === 3);
    await f.manager.idle();
    assert.deepEqual(
      f.agent.inputs.map((r) => r.session.id),
      [api.sessionId, tests.sessionId, api.sessionId],
    );
    assert.ok(f.agent.inputs[2]!.text.startsWith('聊天补充幂等要求'));
    assert.equal(f.agent.inputs[2]!.session.nativeId, 'native-' + api.sessionId);
  } finally {
    gate.resolve();
    await f.cleanup();
  }
});
test('a Lark report to a draft parent waits for its first instruction, then reaches that parent', async () => {
  const f = fixture();
  try {
    const source = f.store.create(incoming('', 'alice', '').route, 'codex', f.dir);
    const parent = await f.manager.createDashboardTask({
      key: 'plan',
      title: '上线计划',
      sourceSessionId: source.id,
    });
    const child = await f.manager.createDashboardTask(
      { key: 'test', title: '回归', objective: '验证幂等', start: true },
      parent.key,
    );
    await until(() => f.agent.inputs.length === 1);
    await f.manager.idle();
    await f.manager.receive({
      ...incoming('/tab report send final 已验证重复提交'),
      route: child.route,
    });
    await until(() => f.store.reports.task(child.taskId!, 1)?.state === 'ready');
    assert.equal(f.store.taskRecord(child.taskId!)?.state, 'review');
    assert.equal(f.store.taskRecord(parent.taskId!)?.deferred, true);
    const report = f.store.taskJobs().find((j) => j.taskId === parent.taskId && j.parentReport);
    assert.equal(report?.state, 'pending');
    assert.equal(f.agent.inputs.length, 1);
    await f.manager.receive(incoming(`/tab task-to ${parent.taskId} 请核验回归结果`, 'alice', ''));
    await until(() => f.store.taskJobs().some((j) => j.id === report!.id && j.state === 'done'));
    assert.equal(
      f.agent.inputs.filter(
        (r) =>
          r.session.id === parent.sessionId &&
          r.text.startsWith('【tab-ai 子任务结果') &&
          r.text.includes('已验证重复提交'),
      ).length,
      1,
    );
  } finally {
    await f.cleanup();
  }
});
test('a task ID cannot attach a local task or redirect a workbench task across Lark chats', async () => {
  const f = fixture();
  try {
    const source = f.store.create(incoming('', 'alice', '').route, 'codex', f.dir);
    const local = await f.manager.createDashboardTask({ key: 'local', title: '仅工作台' });
    const linked = await f.manager.createDashboardTask({
      key: 'linked',
      title: '已关联',
      sourceSessionId: source.id,
    });
    for (const [target, conversation, sender] of [
      [local, 'chat-1', 'alice'],
      [linked, 'chat-2', 'alice'],
      [linked, 'chat-1', 'bob'],
    ] as const) {
      const message = incoming(`/tab task-to ${target.taskId} 继续`, sender, '');
      await f.manager.receive({ ...message, route: { ...message.route, conversation } });
      assert.match(f.channel.sent.at(-1)!.text, /属于你的/);
    }
    assert.equal(f.store.taskJobs().length, 0);
    assert.equal(f.store.get(local.sessionId!)!.route.platform, 'local');
    assert.equal(f.store.taskRecords().length, 2);
  } finally {
    await f.cleanup();
  }
});
test('invalid draft settings create no tasks, messages or agent turns', async () => {
  const f = fixture();
  try {
    let available = models;
    Object.assign(f.agent, {
      async models() {
        return available;
      },
    });
    await f.manager.dashboardModels({ agent: 'codex' });
    for (const bad of [
      { model: 'not-listed' },
      { ...settings, provider: 'wrong' },
      { model: 'fast', effort: 'high' },
      { model: 'analyst' },
    ]) {
      await assert.rejects(
        f.manager.createDashboardTask({ key: 'bad', title: '不要创建', settings: bad }),
      );
    }
    available = [];
    await assert.rejects(
      f.manager.createDashboardTask({ key: 'expired', title: '不要创建', settings }),
      /读取可用模型/,
    );
    assert.equal(f.store.list().length, 0);
    assert.equal(f.store.taskRecords().length, 0);
    assert.equal(f.agent.inputs.length, 0);
    assert.equal(f.channel.sent.length, 0);
  } finally {
    await f.cleanup();
  }
});
test('title generation uses the first non-empty line without splitting a surrogate pair', async () => {
  const { taskTitle } = await import(
    new URL('../src/web/public/workbench.js', import.meta.url).href
  );
  assert.equal(taskTitle('  \n  多端任务\n要求'), '多端任务');
  assert.equal(taskTitle('目'.repeat(59) + '📁'), '目'.repeat(59));
});

test('switching a deferred child updates only the initial stage and rejects a stale or started draft', async () => {
  const f = fixture(),
    server = createDashboard(f.manager, 'token');
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    Object.assign(f.agent, {
      async models() {
        return models;
      },
    });
    const root = await f.manager.createDashboardTask({
      key: 'r',
      title: '订单',
      agent: 'codex',
      settings,
    });
    const child = await f.manager.createDashboardTask(
      { key: 'c', title: '验证', agent: 'codex', settings },
      root.key,
    );
    const id = child.sessionId!,
      stageId = f.store.get(id)!.currentStageId!;
    const url =
      'http://127.0.0.1:' +
      (server.address() as { port: number }).port +
      '/api/sessions/' +
      id +
      '/relay';
    const post = (body: object) =>
      fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: 'Bearer token' },
        body: JSON.stringify(body),
      });
    const data = { action: 'switch-draft', agent: 'claude', stageId, revision: 1 };
    const result = await post(data);
    assert.equal(result.status, 200, await result.text());
    assert.equal(f.store.get(id)?.currentStageId, stageId);
    assert.equal(f.store.get(id)?.settingsRevision, 2);
    assert.equal(f.store.get(id)?.settings, undefined);
    assert.equal(f.store.stages.list(id).length, 1);
    assert.equal(f.store.stages.get(stageId)?.agent, 'claude');
    assert.equal(f.store.taskRecord(child.taskId!)?.agent, 'claude');
    assert.equal(f.store.get(root.sessionId!)?.agent, 'codex');
    assert.equal(f.store.get(root.sessionId!)?.settings?.model, settings.model);
    assert.equal((await post({ ...data, agent: 'codex' })).status, 400);
    assert.equal(
      (
        await post({
          action: 'prepare',
          agent: 'codex',
          key: 'other',
          expectedStageId: stageId,
          expectedRevision: 1,
        })
      ).status,
      400,
    );
    assert.equal(f.agent.inputs.length, 0);
    assert.equal(f.channel.sent.length, 0);
    f.manager.submit(id, '开始验证');
    await until(() => f.agent.inputs.length === 1);
    await f.manager.idle();
    assert.equal(f.agent.inputs[0]?.session.agent, 'claude');
    assert.equal((await post({ ...data, agent: 'codex', revision: 2 })).status, 400);
    assert.equal(f.store.get(id)?.agent, 'claude');
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await f.cleanup();
  }
});

test('a chat turn during a draft capability check prevents replacement', async () => {
  const f = fixture();
  const gate = Promise.withResolvers<void>();
  try {
    const source = f.store.create(incoming('', 'alice', '').route, 'codex', f.dir);
    const root = await f.manager.createDashboardTask({
      key: 'r',
      title: '任务',
      sourceSessionId: source.id,
    });
    const id = root.sessionId!;
    Object.assign(f.agent, {
      async models() {
        await gate.promise;
        return models;
      },
    });
    const swap = f.manager.relay.switchDraft(id, 'claude', f.store.get(id)!.currentStageId!, 0);
    await f.manager.receive(incoming('/tab task-to ' + root.taskId + ' 开始', 'alice', ''));
    gate.resolve();
    await assert.rejects(swap);
    await until(() => f.agent.inputs.length === 1);
    assert.equal(f.store.get(id)?.agent, 'codex');
    assert.equal(f.store.stages.list(id).length, 1);
  } finally {
    gate.resolve();
    await f.cleanup();
  }
});

test('progress includes decisions but browsing, system updates and tool logs do not move a task', async () => {
  const f = fixture();
  try {
    const chat = f.store.create(incoming('', 'alice', '').route, 'codex', f.dir);
    const t = await f.manager.createDashboardTask({
      key: 'r',
      title: '任务',
      sourceSessionId: chat.id,
    });
    assert.equal(t.parentKey, undefined);
    f.store.event(chat.id, 'decision', '{"automatic":true}');
    const decision = f.store.event(t.sessionId!, 'decision', '{}');
    f.store.event(t.sessionId!, 'tool', '{}');
    f.store.event(t.sessionId!, 'system', 'metadata');
    assert.equal(f.manager.taskCatalog().find((n) => n.key === t.key)?.lastProgressAt, decision.at);
    assert.equal(f.store.lastProgressAt(chat.id), undefined);
  } finally {
    await f.cleanup();
  }
});

test('tree keeps closed ancestors, orders by branch progress and respects pinned roots', async () => {
  const { workRoots, byProgress, compareCreated, timeGroup } = await import(
    new URL('../src/web/public/work-navigation.js', import.meta.url).href
  );
  const { buildSessionTree, filterSessionTree } = await import(
    new URL('../src/web/public/dashboard.js', import.meta.url).href
  );
  const node = (id: string, createdAt: number, parentId?: string, state = 'waiting') => ({
    id,
    title: id,
    createdAt,
    parentId,
    state,
    route: {},
    updatedAt: 0,
  });
  const tree = buildSessionTree({
    tasks: [
      node('parent', 1, undefined, 'completed'),
      node('new', 3, 'parent'),
      node('old', 2, 'parent'),
      node('peer', 4),
      node('past', 5, undefined, 'cancelled'),
    ],
  });
  const root = tree.nodes.get('task:parent'),
    old = tree.nodes.get('task:old');
  old.record = { lastProgressAt: 12 };
  assert.deepEqual(
    workRoots(tree, new Set(), '').map((n: any) => n.title),
    ['parent', 'peer'],
  );
  assert.deepEqual(
    workRoots(tree, new Set(['task:peer']), 'task:past').map((n: any) => n.title),
    ['peer', 'parent', 'past'],
  );
  assert.deepEqual(
    root.children.map((n: any) => n.title),
    ['old', 'new'],
  );
  assert.ok(compareCreated(old, root.children[1]) < 0);
  assert.equal([...tree.nodes.values()].sort(byProgress)[0].title, 'old');
  assert.equal(filterSessionTree(tree, { query: 'parent / old' }).matches.size, 1);
  assert.equal(filterSessionTree(tree, { query: '#past' }).matches.size, 1);
  assert.equal(timeGroup(+new Date(2026, 10, 30), new Date(2026, 11, 1)), '昨天');
});
test('model changes keep supported effort, fall back only as needed and retain provider', async () => {
  const { modelSettings } = await import(
    new URL('../src/web/public/work-settings.js', import.meta.url).href
  );
  assert.deepEqual(modelSettings(models[0], 'low'), {
    model: 'analyst',
    provider: 'local',
    effort: 'high',
  });
  assert.deepEqual(modelSettings(models[1], 'high'), { model: 'fast' });
  assert.equal(
    modelSettings(
      { id: 'x', efforts: [{ id: 'low' }, { id: 'high' }], defaultEffort: 'low' },
      'high',
    ).effort,
    'high',
  );
});

test('chat continuity panel presents routing state separately from permissions and masks chat identifiers', async () => {
  const { entryRows, chatLabel } = await import(
    new URL('../src/web/public/continuity.js', import.meta.url).href
  );
  const route = {
    platform: 'lark',
    account: 'internal-bot',
    sender: 'ou_hidden_123456',
    conversation: 'oc_private',
  };
  const label = chatLabel({ route }, [{ id: 'internal-bot', displayName: '项目助手' }], {
    lark: '飞书',
  });
  assert.equal(label, '飞书 · 项目助手 · 用户尾号 123456');
  const grant = {
    input: 'direct',
    focusUntil: 100,
    locations: [
      { label: '私聊话题', group: false },
      { label: '项目组', group: true, scope: '仅本人' },
    ],
  };
  const rows = (now: number, connected = true) =>
    entryRows(grant, 'lark', '商品排期', connected, now);
  assert.equal(rows(99)[0].status, '可直接发送');
  assert.match(rows(100)[0].hint, /接管 商品排期/);
  assert.equal(rows(101)[1].status, '可直接发送');
  assert.match(rows(101)[2].hint, /全员可见/);
  assert.ok(rows(1, false).every((row: { status: string }) => row.status === '机器人未连接'));
  assert.equal(entryRows({ input: 'read' }, 'lark', '商品排期', true)[0].hint, '');
});
