import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { fixture, incoming, until } from './helpers.js';
import { confirmAction } from '../src/web/public/action-dialog.js';
import { createDashboard } from '../src/web/server.js';
import type { Session } from '../src/core/types.js';
import type { TopicRouter } from '../src/core/topic-router.js';

const titleRouter = (generate: NonNullable<TopicRouter['generate']>) => ({
  async classify() {
    return {
      action: 'continue' as const,
      workspace: null,
      instructions: null,
      agent: null,
      task: null,
    };
  },
  generate,
});

const models = [
  { id: 'analyst', provider: 'local', label: 'Analyst', efforts: [{ id: 'high', label: '高' }] },
  { id: 'fast', label: 'Fast', efforts: [] },
];
const settings = { model: 'analyst', effort: 'high' };
test('dashboard scripts avoid browser prompts that can interrupt fullscreen', async () => {
  const ts = await import('typescript');
  const root = new URL('../src/web/public/', import.meta.url);
  for (const name of readdirSync(root).filter((file) => file.endsWith('.js'))) {
    const source = ts.createSourceFile(
      name,
      readFileSync(new URL(name, root), 'utf8'),
      ts.ScriptTarget.Latest,
    );
    function visit(node: import('typescript').Node) {
      if (ts.isCallExpression(node))
        assert.doesNotMatch(
          node.expression.getText(source),
          /^(?:(?:window|globalThis)\.)?(?:alert|confirm|prompt)$/,
          name,
        );
      ts.forEachChild(node, visit);
    }
    visit(source);
  }
});

test('in-page actions require a fresh explicit confirmation on every opening', async () => {
  const fields = {
    h2: { textContent: '' },
    p: { textContent: '' },
    '.primary': { textContent: '' },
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
  const ask = (title: string, detail: string) => confirmAction(title, detail, dialog);
  const detail = '任务 A · 第 2 版\n任务 B · 第 1 版';
  const retry = ask('重新验收 2 项', detail);
  assert.equal(dialog.open, true);
  assert.equal(await ask('验收通过', '其他任务'), false);
  assert.equal(fields.p.textContent, detail);
  assert.equal(fields['.primary'].textContent, '重新验收 2 项');
  dialog.close('confirm');
  assert.equal(await ask('发送消息', '重复提交'), false);
  assert.equal(await retry, true);
  const escape = ask('发送消息', '草稿版本有变化');
  assert.equal(fields.h2.textContent, '发送消息');
  dialog.close();
  assert.equal(await escape, false);
  const cancel = ask('重新验收 2 项', detail);
  dialog.close('cancel');
  assert.equal(await cancel, false);
});

test('Workbench places task details right after progress and keeps Console navigation unchanged', async () => {
  const { taskTabs } = await import('../src/web/public/dashboard.js');
  assert.deepEqual(taskTabs(true).slice(0, 3), [
    ['conversation', '进展'],
    ['details', '任务详情'],
    ['structure', '子任务'],
  ]);
  assert.deepEqual(
    taskTabs(false).map(([key]) => key),
    ['structure', 'conversation', 'results', 'todos', 'records', 'stages'],
  );
});

test('Workbench and Console open the selected task in a separate tab without retaining an opener', async () => {
  const { setupClientLink } = await import('../src/web/public/dashboard.js');
  const origin = 'https://example.test';
  for (const daily of [true, false]) {
    const target = daily ? '/' : '/work';
    const label = { textContent: '' };
    const link = Object.assign(new EventTarget(), {
      origin,
      pathname: target,
      href: '',
      querySelector: () => label,
    });
    const opened: string[] = [];
    const browser = {
      location: { origin },
      open(url: string, where: string) {
        assert.equal(where, '_blank');
        opened.push(url);
        const tab = {
          opener: {} as object | null,
          location: {
            replace(value: string) {
              assert.equal(tab.opener, null);
              opened.push(value);
            },
          },
        };
        return tab;
      },
    };
    setupClientLink(link, daily, browser);
    assert.equal(label.textContent, daily ? 'Console' : 'Workbench');
    assert.equal(link.href, target);
    // The dashboard refreshes the destination as the selected task changes.
    link.href = origin + target + '?node=task%3Aselected';
    const click = () => link.dispatchEvent(new Event('click', { cancelable: true }));
    assert.equal(click(), false);
    assert.deepEqual(opened, ['about:blank', link.href]);
    link.pathname = '/setup';
    click();
    link.pathname = target;
    link.origin = 'https://other.example.test';
    click();
    assert.equal(opened.length, 2);
  }
});

test('workbench bounds the sidebar without sacrificing the conversation or losing a saved width', async () => {
  const { sidebarSize } = await import('../src/web/public/workbench.js');
  assert.deepEqual(sidebarSize(1440, 0), { min: 208, max: 520, width: 280 });
  assert.equal(sidebarSize(1024, Number.NaN).width, 224);
  assert.equal(sidebarSize(1440, 10).width, 208);
  assert.equal(sidebarSize(1920, 800).width, 520);
  const preference = 410;
  for (const width of [761, 840, 980, 1440, 1920]) {
    const size = sidebarSize(width, preference);
    assert.ok(width - size.width >= 520);
    assert.equal(size.width, Math.min(preference, size.max));
  }
  assert.equal(sidebarSize(1440, preference).width, preference);
});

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
      ['/action-dialog.js', 'text/javascript'],
      ['/history-search.js', 'text/javascript'],
      ['/theme.js', 'text/javascript'],
      ['/work-navigation.js', 'text/javascript'],
      ['/work-settings.js', 'text/javascript'],
      ['/approval-labels.js', 'text/javascript'],
      ['/approval-policy-save.js', 'text/javascript'],
      ['/transcript-scroll.js', 'text/javascript'],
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
test('workbench creation summarizes the complete goal when the title is omitted', async () => {
  const objective = '背景说明\n让 Ray History Server 支持 TOS 存储，验证历史任务展示与日志读取。';
  let calls = 0;
  const f = fixture(
    titleRouter(async (input: unknown, instructions: string) => {
      calls++;
      assert.deepEqual(input, { objective });
      assert.match(instructions, /标题/);
      return { title: 'Ray History Server 支持 TOS' };
    }),
  );
  try {
    const created = await f.manager.createDashboardTask({ key: 'goal-title', objective });
    assert.equal(created.title, 'Ray History Server 支持 TOS');
    assert.equal(f.store.get(created.sessionId!)?.title, created.title);
    assert.equal(f.store.taskRecord(created.taskId!)?.title, created.title);
    assert.equal(f.store.taskRecord(created.taskId!)?.objective, objective);
    assert.equal(calls, 1);
    assert.equal(f.agent.inputs.length, 0, 'generating a title does not execute the task');
    const child = await f.manager.createDashboardTask(
      { key: 'goal-child', title: '  ', objective },
      created.key,
    );
    assert.equal(child.title, created.title);
    assert.equal(child.parentKey, created.key);
    assert.equal(calls, 2);
    assert.equal(f.agent.inputs.length, 0);
  } finally {
    await f.cleanup();
  }
});

test('workbench creation preserves an explicit title and rejects a draft with neither title nor goal', async () => {
  let calls = 0;
  const f = fixture(
    titleRouter(async () => {
      calls++;
      return { title: '自动标题' };
    }),
  );
  try {
    const created = await f.manager.createDashboardTask({
      key: 'manual-title',
      title: '  人工标题  ',
      objective: '完整目标',
    });
    assert.equal(created.title, '人工标题');
    assert.equal(calls, 0);
    const before = f.store.taskRecords().length;
    await assert.rejects(
      f.manager.createDashboardTask({ key: 'missing-title', title: '  ', objective: '\n  ' }),
      /标题或目标/,
    );
    assert.equal(f.store.taskRecords().length, before);
    assert.equal(calls, 0);
  } finally {
    await f.cleanup();
  }
});

test('task creation API accepts a goal without a title and keeps the generated title on retries', async () => {
  let title = '订单幂等校验';
  const f = fixture(titleRouter(async () => ({ title }))),
    server = createDashboard(f.manager, 'token');
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  const input = { key: 'api-goal-title', objective: '验证订单重试不会重复扣款' };
  const post = (body: unknown) =>
    fetch(base + '/api/task-nodes', {
      method: 'POST',
      headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  try {
    const first = await post(input);
    assert.equal(first.status, 201);
    const created = (await first.json()) as any;
    assert.equal(created.title, '订单幂等校验');
    title = '另一个标题';
    const second = await post(input);
    assert.equal(second.status, 201);
    const retry = (await second.json()) as any;
    assert.equal(retry.id, created.id);
    assert.equal(retry.title, created.title);
    assert.equal(f.store.taskRecords().length, 1);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await f.cleanup();
  }
});

test('invalid or unavailable title generation falls back to the goal without changing task execution', async () => {
  for (const generated of [
    null,
    { title: '' },
    { title: '长'.repeat(61) },
    { title: '跨行\n标题' },
    { title: '标题', command: 'run' },
  ]) {
    const f = fixture(titleRouter(async () => generated));
    try {
      const created = await f.manager.createDashboardTask({
        key: 'fallback',
        objective: '  \n订单幂等验证\n完整验收标准',
      });
      assert.equal(created.title, '订单幂等验证');
      assert.equal(f.agent.inputs.length, 0);
      assert.equal(f.store.taskJobs().length, 0);
    } finally {
      await f.cleanup();
    }
  }
  const f = fixture(
    titleRouter(async () => {
      throw Error('provider unavailable');
    }),
  );
  try {
    const created = await f.manager.createDashboardTask({
      key: 'offline',
      objective: '修复日志读取',
    });
    assert.equal(created.title, '修复日志读取');
    assert.equal(f.agent.inputs.length, 0);
  } finally {
    await f.cleanup();
  }
});

test('title generation has a bounded wait even when the provider ignores cancellation', async (t) => {
  const { summarizeTaskTitle } = await import('../src/core/task-title.js');
  let requested: AbortSignal | undefined;
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const title = summarizeTaskTitle(
    '视频去重回归验证',
    async (_input, _instructions, _schema, signal) => {
      requested = signal;
      return new Promise(() => {});
    },
    new AbortController().signal,
  );
  t.mock.timers.tick(60_000);
  assert.equal(await title, '视频去重回归验证');
  assert.equal(requested?.aborted, true);
});

test('an already cancelled title request does not start provider work or leave an unhandled rejection', async () => {
  const { summarizeTaskTitle } = await import('../src/core/task-title.js');
  const controller = new AbortController();
  controller.abort(new Error('service stopping'));
  let calls = 0;
  const title = await summarizeTaskTitle(
    '订单核验',
    async () => {
      calls++;
      return { title: '另一个标题' };
    },
    controller.signal,
  );
  assert.equal(title, '订单核验');
  assert.equal(calls, 0);
  await new Promise((resolve) => setImmediate(resolve));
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
      {
        ...node('past', 5, undefined, 'completed'),
        revision: 1,
        userAcceptance: { revision: 1, at: 6, source: 'dashboard' },
      },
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
