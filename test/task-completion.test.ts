import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { fixture, incoming, until } from './helpers.js';
import { completedTaskActions, composerState } from '../src/web/public/workbench.js';

const result = { summary: '验收记录', artifacts: [], checks: ['全部通过'], issues: [] };
const root = (f: ReturnType<typeof fixture>) =>
  f.manager.createDashboardTask({
    key: 'root',
    title: '测试',
    objective: '验证结果',
    start: true,
    agent: 'codex',
    workspace: 'default',
  });

test('completion releases only after the report turn ends and serializes immediate follow-up with teardown', async () => {
  const f = fixture();
  const gate = Promise.withResolvers<void>();
  const releases: string[] = [];
  let releasedInsideTurn = false;
  let reported = false;
  Object.assign(f.agent, {
    async release(id: string) {
      releases.push(id);
      await gate.promise;
    },
  });
  f.agent.handler = async (run) => {
    if (!run.session.nativeId) {
      run.hooks.nativeId('native-test');
      f.manager.tasks.report(run.session.id, result);
      releasedInsideTurn = releases.length > 0;
      run.hooks.text('报告之后的回复');
    } else {
      const client = new Client({ name: 'follow-up', version: '1' });
      try {
        await client.connect(
          new StreamableHTTPClientTransport(new URL(run.taskBridge!.url), {
            requestInit: { headers: { Authorization: `Bearer ${run.taskBridge!.token}` } },
          }),
        );
        const response = await client.callTool({
          name: 'task_report',
          arguments: { ...result, summary: '追问后的新版交付' },
        });
        reported = !response.isError;
      } finally {
        await client.close();
      }
      run.hooks.text('追问答复');
    }
  };
  try {
    const t = await root(f);
    const id = t.sessionId!;
    await until(() => releases.length === 1);
    assert.equal(releasedInsideTurn, false);
    const before = f.store.get(id)!;
    assert.equal(before.status, 'idle');
    assert.equal(before.nativeId, 'native-test');
    const first = f.agent.inputs[0]!.taskBridge!;
    f.manager.submit(id, '追问：怎么验证的？', 'same-key');
    f.manager.submit(id, '追问：怎么验证的？', 'same-key');
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(f.agent.inputs.length, 1);
    assert.equal(f.store.taskRecord(t.taskId!)?.state, 'queued');
    assert.equal(f.store.taskRecord(t.taskId!)?.revision, 2);
    gate.resolve();
    await until(() => releases.length === 2);
    await f.manager.idle();
    assert.deepEqual(releases, [id, id]);
    assert.equal(f.agent.inputs.length, 2);
    const second = f.agent.inputs[1]!;
    assert.equal(second.session.nativeId, before.nativeId);
    assert.equal(second.session.currentStageId, before.currentStageId);
    assert.notEqual(second.taskBridge!.token, first.token);
    assert.match(second.text, /任务已重新打开/);
    assert.equal(reported, true);
    for (const bridge of [first, second.taskBridge!])
      await assert.rejects(fetch(bridge.url, { method: 'POST', body: '{}' }));
    assert.equal(f.store.taskRecord(t.taskId!)?.state, 'completed');
    assert.equal(f.store.taskRecord(t.taskId!)?.revision, 3);
    assert.equal(f.store.taskRecord(t.taskId!)?.result?.summary, '追问后的新版交付');
    assert.equal(
      f.manager.taskCatalog().find((n) => n.taskId === t.taskId)?.goalState,
      'user_review',
    );
    assert.ok(f.store.reports.task(t.taskId!, 1));
    assert.equal(f.store.get(id)?.status, 'idle');
    assert.equal(f.channel.closedNotices.length, 0);
    assert.deepEqual(
      f.store
        .events(id)
        .filter((e) => e.type === 'response')
        .map((e) => e.text),
      ['报告之后的回复', '追问答复'],
    );
  } finally {
    gate.resolve();
    await f.cleanup();
  }
});

test('a child follow-up reopens the accepted child and parent while preserving their sessions', async () => {
  const f = fixture();
  const releases: string[] = [];
  Object.assign(f.agent, {
    async release(id: string) {
      releases.push(id);
    },
  });
  f.agent.handler = async (run) => {
    run.hooks.nativeId('native-' + run.session.id);
    if (
      run.session.parentSessionId &&
      !run.text.startsWith('追问') &&
      !run.text.startsWith('重新验证')
    )
      f.manager.tasks.report(run.session.id, result);
    run.hooks.text('完成本轮');
  };
  try {
    const t = await root(f);
    await until(() => f.store.taskRecord(t.taskId!)?.state === 'waiting');
    const child = await f.manager.tasks.createChild(t.sessionId!, {
      key: 'test',
      title: '独立验证',
      objective: '验证子项',
      criteria: '全部通过',
    });
    const id = child.sessionId!;
    await until(() => f.store.taskRecord(child.id)?.state === 'review');
    await f.manager.idle();
    assert.deepEqual(releases, []);
    f.manager.tasks.review(t.sessionId!, child.id, 1, true, '通过');
    await f.manager.idle();
    assert.deepEqual(releases, [id]);
    f.manager.tasks.report(t.sessionId!, result);
    await f.manager.idle();
    assert.deepEqual(releases, [id, t.sessionId]);
    f.manager.tasks.acceptRoot(t.taskId!, 1, 'chat');
    await f.manager.receive({ ...incoming('追问：验证范围？'), route: child.route });
    await until(() => f.store.taskRecord(child.id)?.state === 'waiting');
    assert.equal(releases.length, 2);
    assert.equal(f.store.taskRecord(child.id)?.result, undefined);
    assert.equal(f.store.taskRecord(child.id)?.acceptance, undefined);
    assert.equal(f.store.taskRecord(t.taskId!)?.userAcceptance, undefined);
    assert.equal(f.store.taskRecord(t.taskId!)?.revision, 2);
    assert.throws(
      () => f.manager.tasks.review(t.sessionId!, child.id, 1, true, '旧报告'),
      /报告已变化/,
    );
    assert.throws(() => f.manager.tasks.report(t.sessionId!, result), /子任务/);
    assert.equal(f.store.taskRecord(t.taskId!)?.state, 'waiting');
    assert.equal(f.store.taskRecord(t.taskId!)?.result, undefined);
    assert.equal(f.store.taskRecord(child.id)?.revision, 2);
    assert.equal(f.agent.inputs.at(-1)?.session.id, id);
    assert.equal(f.agent.inputs.at(-1)?.session.nativeId, 'native-' + id);
    assert.equal(f.store.taskRecords().length, 2);
  } finally {
    await f.cleanup();
  }
});

test('failed cleanup preserves completion, closes the bridge and respects an explicit close', async () => {
  const f = fixture();
  let attempts = 0;
  Object.assign(f.agent, {
    async release() {
      if (++attempts === 1) throw Error('failed');
    },
  });
  f.agent.handler = async (run) => {
    run.hooks.nativeId('original');
    f.manager.tasks.report(run.session.id, result);
  };
  try {
    const t = await root(f);
    const id = t.sessionId!;
    await until(() => attempts === 1);
    await f.manager.idle();
    assert.ok(f.store.events(id).some((e) => e.text.includes('运行资源释放失败')));
    await assert.rejects(fetch(f.agent.inputs[0]!.taskBridge!.url));
    f.manager.closeSession(id);
    assert.throws(() => f.manager.submit(id, '追问：依据是什么？'), /恢复/);
    assert.equal(f.store.get(id)?.status, 'closed');
    assert.equal(f.store.taskRecord(t.taskId!)?.state, 'completed');
    assert.equal(f.store.get(id)?.nativeId, 'original');
    assert.equal(f.agent.inputs.length, 1);
  } finally {
    await f.cleanup();
  }
});

test('workbench uses one send action and explains when a delivery reopens', () => {
  const task = { state: 'completed' };
  assert.ok(completedTaskActions({ status: 'idle' }, task));
  assert.ok(completedTaskActions({ status: 'idle', topicCompleted: true }, undefined));
  for (const status of ['closed', 'detached'])
    assert.equal(completedTaskActions({ status }, task), false);
  assert.equal(completedTaskActions({ status: 'idle' }, { state: 'review' }), false);
  const s = { id: 'session', status: 'idle' };
  assert.match(composerState(s, task).hint, /退出当前版本验收/);
  assert.match(
    composerState(s, { ...task, revision: 2, userAcceptance: { revision: 2 } }).hint,
    /重新打开/,
  );
  assert.match(composerState(s, { state: 'review' }).hint, /撤回/);
  for (const status of ['closed', 'detached', 'waiting'])
    assert.ok(composerState({ ...s, status }, task).disabled);
  for (const state of ['paused', 'cancelled']) assert.ok(composerState(s, { state }).disabled);
  assert.ok(composerState(s, { state: 'waiting' }, [{ sessionId: s.id }]).disabled);
  assert.ok(
    !composerState(s, { state: 'waiting' }, [{ sessionId: s.id, expiresAt: 1 }], 2).disabled,
  );
  assert.ok(composerState({ ...s, status: 'running' }, { executionMode: 'interactive' }).disabled);
  assert.match(composerState({ ...s, status: 'running' }, { state: 'running' }).hint, /排队/);
  assert.ok(!composerState(s, { state: 'waiting' }).disabled);
});

test('a retained Codex worker exits on completion and the next question resumes the same thread in a new process', async () => {
  const { copyFileSync, chmodSync, readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const { CodexAdapter } = await import('../src/agents/codex.js');
  const f = fixture();
  const command = join(f.dir, 'codex-scopes.mjs');
  copyFileSync(new URL('./fixtures/fake-codex-scopes.mjs', import.meta.url), command);
  chmodSync(command, 0o755);
  const adapter = new CodexAdapter(command);
  Object.assign(f.agent, { release: (id: string) => adapter.release(id) });
  f.agent.handler = async (run) => {
    await adapter.run({
      ...run,
      hooks: { ...run.hooks, ask: async () => ({ allow: true, scope: 'session' }) },
    });
    if (f.agent.inputs.length === 1) f.manager.tasks.report(run.session.id, result);
  };
  try {
    const t = await root(f);
    const id = t.sessionId!;
    await until(() => f.agent.inputs.length === 1);
    await f.manager.idle();
    const trace = () =>
      readFileSync(join(f.dir, 'scope-trace.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
    const start = trace().find((m) => m.method === 'thread/start');
    assert.equal(f.store.taskRecord(t.taskId!)?.state, 'completed');
    const nativeId = f.store.get(id)!.nativeId;
    assert.ok(nativeId);
    assert.throws(() => process.kill(start.pid, 0), { code: 'ESRCH' });
    f.manager.submit(id, '追问：验证方法？');
    await until(() => f.agent.inputs.length === 2);
    await f.manager.idle();
    const resume = trace().find((m) => m.method === 'thread/resume');
    assert.notEqual(resume.pid, start.pid);
    assert.equal(resume.params.threadId, nativeId);
    assert.equal(f.store.get(id)?.nativeId, nativeId);
    assert.equal(f.store.get(id)?.status, 'idle');
    assert.equal(f.store.taskRecord(t.taskId!)?.state, 'waiting');
    assert.equal(f.store.taskRecord(t.taskId!)?.userAcceptance, undefined);
  } finally {
    await f.cleanup();
    await adapter.close();
  }
});

test('the workbench filters use the same single task status as the tree and headings', async () => {
  const { taskDisplayState, taskStatusLabels, taskStatusDetail } =
    await import('../src/web/public/workbench.js');
  const { filterSessionTree } = await import('../src/web/public/dashboard.js');
  const { taskLabels } = await import('../src/core/task-status.js');
  assert.deepEqual(taskStatusLabels, { ...taskLabels, cancelled: '已取消' });
  assert.deepEqual(Object.values(taskStatusLabels), [
    '待开始',
    '进行中',
    '待我处理',
    '已暂停',
    '已完成',
    '已归档',
    '已取消',
  ]);
  const cases = [
    ['provisioning', 'idle', 'active'],
    ['needs_goal', 'idle', 'ready'],
    ['queued', 'idle', 'active'],
    ['waiting', 'idle', 'paused'],
    ['running', 'running', 'active'],
    ['running', 'waiting', 'paused'],
    ['active', 'error', 'attention'],
    ['active', 'interrupted', 'attention'],
    ['cancelled', 'idle', 'cancelled'],
    ['blocked', 'idle', 'attention'],
    ['review', 'idle', 'paused'],
    ['paused', 'idle', 'paused'],
    ['active', 'detached', 'paused'],
    ['active', 'closed', 'archived'],
    ['paused', 'closed', 'archived'],
    ['completed', 'idle', 'completed'],
    ['completed', 'closed', 'archived'],
    ['cancelled', 'closed', 'cancelled'],
  ];
  const nodes = new Map();
  for (const [goalState, status, expected] of cases) {
    const n = { record: { goalState }, session: { status }, key: goalState + status };
    const displayState = taskDisplayState(n);
    assert.equal(displayState, expected, n.key);
    nodes.set(n.key, { ...n, displayState });
  }
  for (const key of Object.keys(taskStatusLabels)) {
    const { matches } = filterSessionTree({ nodes }, { displayState: key });
    assert.deepEqual(
      [...matches],
      cases.filter((c) => c[2] === key).map((c) => c[0] + c[1]),
    );
  }
  const review = {
    record: { goalState: 'review', acceptance: { state: 'running' } },
    session: { status: 'idle' },
  };
  assert.equal(taskDisplayState(review), 'active');
  assert.match(taskStatusDetail(review), /验收中/);
  assert.equal(taskDisplayState(review, true), 'attention');
  assert.equal(
    taskDisplayState({
      ...review,
      record: { goalState: 'review', acceptance: { state: 'blocked', retryable: true } },
    }),
    'active',
  );
  assert.equal(
    taskDisplayState({
      ...review,
      record: { goalState: 'review', acceptance: { state: 'blocked', retryable: false } },
    }),
    'attention',
  );
});
