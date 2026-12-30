import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fixture, incoming, until } from './helpers.js';
import { Store } from '../src/core/store.js';
import { taskBridge } from '../src/core/task-bridge.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { validateTopicDecision } from '../src/core/topic-router.js';
const result = (summary: string) => ({ summary, artifacts: [], checks: ['核对完成'], issues: [] });
const child = (key: string) => ({
  key,
  title: key,
  objective: `完成 ${key}`,
  criteria: '给出结论',
  context: '只给必要资料',
  workspaceMode: 'shared' as const,
  dependencies: [],
});
const root = async (f: ReturnType<typeof fixture>, objective = '主目标') => {
  const source = f.store.create(incoming('', 'alice', '').route, 'codex', f.dir);
  source.nativeId = 'old-main';
  f.store.save(source);
  f.store.event(source.id, 'user', '私密主聊天历史');
  return f.manager.createTask({
    sourceSessionId: source.id,
    key: randomUUID(),
    title: '主任务',
    objective,
    workspace: 'default',
  });
};

test('root/children auto scheduling keeps native sessions and task inputs independent, returns only result packets', async () => {
  const f = fixture();
  let parents = 0;
  f.agent.handler = async (run) => {
    run.hooks.nativeId(`native-${run.session.id}`);
    const task = f.manager.tasks.forSession(run.session.id)!;
    if (!task.parentId) {
      parents++;
      if (parents === 1) {
        await f.manager.tasks.createChild(run.session.id, child('A'));
        await f.manager.tasks.createChild(run.session.id, child('B'));
      } else {
        for (const t of f.manager.tasks.listForSession(run.session.id).slice(1))
          if (t.state === 'review')
            f.manager.tasks.review(run.session.id, t.id, t.revision, true, '验收通过');
        if (
          f.manager.tasks
            .listForSession(run.session.id)
            .slice(1)
            .every((t) => t.state === 'completed') &&
          !f.store.taskJobs().some((j) => j.taskId === task.id && j.state === 'pending')
        )
          f.manager.tasks.report(run.session.id, result('汇总 A 和 B'));
      }
    } else {
      run.hooks.text('只在子话题出现的原始推演');
      f.manager.tasks.report(run.session.id, result(task.title + '成果'));
    }
  };
  try {
    const t = await root(f);
    await until(
      () =>
        f.manager.tasks
          .tree(t)
          .filter(
            (c) =>
              c.state === 'review' &&
              c.sessionId &&
              f.store.get(c.sessionId)?.status === 'idle' &&
              f.store.reports.task(c.id, c.revision)?.state === 'ready',
          ).length === 2,
    );
    await f.manager.idle();
    const a = f.manager.tasks.tree(t).find((c) => c.title === 'A')!;
    await f.manager.receive({ ...incoming('/tab report send'), route: a.route });
    await until(() => f.store.taskRecord(t.id)?.state === 'completed');
    await f.manager.idle();
    const tree = f.manager.tasks.tree(t);
    assert.equal(tree.length, 3);
    assert.equal(new Set(tree.map((t) => t.sessionId)).size, 3);
    assert.ok(tree.every((t) => t.state === 'completed'));
    const inputs = f.agent.inputs.map((r) => r.text);
    assert.ok(inputs.every((t) => !t.includes('私密主聊天历史')));
    assert.ok(
      f.agent.inputs
        .filter((r) => r.session.id === t.sessionId)
        .every((r) => !r.text.includes('只在子话题出现的原始推演')),
    );
    assert.ok(
      f.agent.inputs
        .filter((r) => r.session.id === t.sessionId)
        .some((r) => r.text.includes('A成果')),
    );
    assert.equal(f.store.current(incoming('', 'alice', '').route)?.nativeId, 'old-main');
    assert.ok(tree.slice(1).every((t) => t.workspace === f.dir));
  } finally {
    await f.cleanup();
  }
});

test('a parent can create 100 direct children even with nested work and concurrent requests', async () => {
  const f = fixture();
  f.agent.handler = async () => {};
  try {
    const t = await root(f);
    await until(() => f.store.taskRecord(t.id)?.state === 'waiting');
    const create = (key: string, sessionId = t.sessionId!) =>
      f.manager.tasks.createChild(sessionId, { ...child(key), start: false });
    const branch = await create('branch');
    await create('nested', branch.sessionId!);
    for (let i = 2; i <= 99; i++) await create(`child-${i}`);

    const attempts = await Promise.allSettled([create('last-a'), create('last-b')]);
    const rejected = attempts.filter((r) => r.status === 'rejected');
    assert.equal(rejected.length, 1);
    assert.match(rejected[0]!.reason.message, /100 个直接子任务/);
    assert.equal(f.manager.tasks.listForSession(t.sessionId!).length, 101);
    assert.equal((await create('branch')).id, branch.id);
    await assert.rejects(create('overflow'), /100 个直接子任务/);
    assert.match(f.manager.tasks.context(t.sessionId!), /"sessionTotal":102/);
  } finally {
    await f.cleanup();
  }
});

test('the 256-task tree limit includes the root and all branches', async () => {
  const f = fixture();
  f.agent.handler = async () => {};
  try {
    const t = await root(f);
    await until(() => f.store.taskRecord(t.id)?.state === 'waiting');
    const create = (key: string) =>
      f.manager.tasks.createChild(t.sessionId!, { ...child(key), start: false });
    for (let i = 0; i < 3; i++) {
      const branch = await create(`branch-${i}`);
      for (let j = 0; j < (i === 2 ? 51 : 100); j++)
        f.store.saveTask({
          ...branch,
          id: randomUUID(),
          key: randomUUID(),
          parentId: branch.id,
          sessionId: undefined,
          state: 'cancelled',
        });
    }
    await create('last');
    await assert.rejects(create('overflow'), /256 个任务/);
    assert.equal(f.manager.tasks.tree(t).length, 256);
  } finally {
    await f.cleanup();
  }
});

test('a long-running task still accepts direct messages and child input after its fortieth turn', async () => {
  const f = fixture();
  f.agent.handler = async () => {};
  try {
    const t = await root(f);
    await until(() => f.store.taskRecord(t.id)?.state === 'waiting');
    const c = await f.manager.tasks.createChild(t.sessionId!, {
      ...child('manual-child'),
      start: false,
    });
    const current = f.store.taskRecord(t.id)!;
    current.autoTurns = 40;
    current.automaticTurns = 40;
    f.store.saveTask(current);

    await f.manager.receive({ ...incoming('继续父任务'), route: t.route });
    await until(
      () =>
        f.store.taskRecord(t.id)?.state === 'blocked' ||
        f.agent.inputs.some((r) => r.text.startsWith('继续父任务')),
    );
    await f.manager.receive({ ...incoming('继续子任务'), route: c.route });
    await f.manager.idle();
    assert.equal(f.store.taskRecord(t.id)?.state, 'waiting');
    assert.equal(f.store.taskRecord(t.id)?.automaticTurns, 0);
    assert.ok(
      f.agent.inputs.some((r) => r.session.id === t.sessionId && r.text.startsWith('继续父任务')),
    );
    assert.ok(
      f.agent.inputs.some((r) => r.session.id === c.sessionId && r.text.includes('继续子任务')),
    );
  } finally {
    await f.cleanup();
  }
});

test('only consecutive automatic work consumes the budget and its forty-first turn is held', async () => {
  const f = fixture();
  f.agent.handler = async () => {};
  try {
    const t = await root(f);
    await until(() => f.store.taskRecord(t.id)?.state === 'waiting');
    assert.equal(
      f.store.taskRecord(t.id)?.automaticTurns,
      0,
      'user-created initial work is exempt',
    );
    for (let turn = 1; turn <= 40; turn++) {
      const job = f.store.enqueueTask(t.id, `${t.id}:automatic:${turn}`, `自动工作 ${turn}`);
      f.manager.tasks.kick();
      await until(() => f.store.taskJobs().find((j) => j.id === job.id)?.state === 'done');
    }
    assert.equal(f.store.taskRecord(t.id)?.automaticTurns, 40);
    assert.equal(f.store.taskRecord(t.id)?.autoTurns, 41);
    const last = f.store.enqueueTask(t.id, `${t.id}:automatic:41`, '第 41 轮自动工作');
    f.manager.tasks.kick();
    await until(() => f.store.taskJobs().find((j) => j.id === last.id)?.state === 'held');
    assert.equal(f.agent.inputs.length, 41);
    assert.equal(f.store.taskRecord(t.id)?.state, 'waiting');
    assert.equal(
      f.store.events(t.sessionId!).filter((e) => e.type === 'task_automatic_budget_exhausted')
        .length,
      1,
    );
    f.manager.tasks.kick();
    await f.manager.idle();
    assert.equal(f.agent.inputs.length, 41, 'a held job is not dispatched again');
  } finally {
    await f.cleanup();
  }
});

test('an exhausted automatic budget holds rework without blocking user work or descendants', async () => {
  const f = fixture();
  f.agent.handler = async () => {};
  try {
    const t = await root(f);
    await until(() => f.store.taskRecord(t.id)?.state === 'waiting');
    const c = await f.manager.tasks.createChild(t.sessionId!, child('rework'));
    await until(() => f.store.taskRecord(c.id)?.state === 'waiting');
    const report = f.manager.tasks.report(c.sessionId!, result('首次成果'));
    report.automaticTurns = 40;
    f.store.saveTask(report);
    f.manager.tasks.review(t.sessionId!, c.id, report.revision, false, '请自动返工');
    const job = () =>
      f.store.taskJobs().find((j) => j.key === `${c.id}:rework:${report.revision}`)!;
    await until(() => job().state !== 'pending');
    assert.equal(job().state, 'held');
    assert.equal(job().holdReason, 'automatic_budget');
    assert.match(f.manager.tasks.describe(f.store.taskRecord(c.id)!), /自动预算/);

    const g = await f.manager.tasks.createChild(c.sessionId!, {
      ...child('descendant'),
      start: false,
    });
    await f.manager.receive({ ...incoming('新指令'), route: c.route });
    await f.manager.receive({ ...incoming('孙任务指令'), route: g.route });
    await until(() =>
      f.agent.inputs.some((r) => r.session.id === g.sessionId && r.text.includes('孙任务指令')),
    );
    await f.manager.idle();
    assert.equal(job().state, 'held', 'a user message does not replay the held job');
    assert.ok(
      f.agent.inputs.some((r) => r.session.id === c.sessionId && r.text.startsWith('新指令')),
    );

    await f.manager.receive({ ...incoming('/tab task-resume'), route: c.route });
    await until(() => job().state === 'done');
    assert.equal(f.agent.inputs.filter((r) => r.text.includes('请自动返工')).length, 1);
  } finally {
    await f.cleanup();
  }
});

test('automatic exhaustion parks the entire existing automatic backlog before user input resets the budget', async () => {
  const f = fixture();
  f.agent.handler = async () => {};
  try {
    const t = await root(f);
    await until(() => f.store.taskRecord(t.id)?.state === 'waiting');
    const task = f.store.taskRecord(t.id)!;
    task.automaticTurns = 40;
    task.state = 'queued';
    f.store.saveTask(task);
    f.store.enqueueTask(t.id, `${t.id}:user:new`, '新用户工作');
    const first = f.store.enqueueTask(t.id, `${t.id}:automatic:first`, '旧自动工作一');
    const last = f.store.enqueueTask(t.id, `${t.id}:automatic:last`, '旧自动工作二');
    f.manager.tasks.kick();
    await until(() =>
      f.store.taskJobs().some((j) => j.key === `${t.id}:user:new` && j.state === 'done'),
    );
    await f.manager.idle();
    const held = f.store.taskJobs().filter((j) => j.taskId === t.id && j.state === 'held');
    assert.deepEqual(
      held.map((j) => j.id),
      [first.id, last.id],
    );
    assert.ok(!f.agent.inputs.some((run) => run.text.includes('旧自动工作')));
    assert.equal(f.store.taskRecord(t.id)?.automaticTurns, 0);
    assert.throws(
      () => f.manager.tasks.report(t.sessionId!, result('不能忽略暂存工作')),
      /待明确继续/,
    );
    f.manager.tasks.cancel(t.id);
    assert.ok(
      f.store
        .taskJobs()
        .filter((j) => [first.id, last.id].includes(j.id))
        .every((j) => j.state === 'cancelled' && !j.holdReason),
    );
  } finally {
    await f.cleanup();
  }
});

test('an explicit resume resets its node budget without releasing held work in descendants', async () => {
  const f = fixture();
  f.agent.handler = async () => {};
  try {
    const t = await root(f);
    await until(() => f.store.taskRecord(t.id)?.state === 'waiting');
    const c = await f.manager.tasks.createChild(t.sessionId!, {
      ...child('held-child'),
      start: false,
    });
    const current = f.store.taskRecord(t.id)!;
    current.automaticTurns = 40;
    f.store.saveTask(current);
    const held = f.store.enqueueTask(c.id, `${c.id}:automatic:held`, '待核对的子任务自动工作');
    held.state = 'held';
    held.holdReason = 'automatic_budget';
    f.store.saveTaskJob(held);
    f.manager.tasks.resume(t.id);
    assert.equal(f.store.taskRecord(t.id)?.automaticTurns, 0);
    assert.equal(f.store.taskJobs().find((j) => j.id === held.id)?.state, 'held');
    assert.equal(f.agent.inputs.length, 1, 'resuming an empty queue does not invent work');
  } finally {
    await f.cleanup();
  }
});

test('held work is visible in the task API and Lark card without persisting presentation fields', async () => {
  const { createDashboard } = await import('../src/web/server.js');
  const { larkSessionCard } = await import('../src/channels/lark-session-card.js');
  const f = fixture();
  f.agent.handler = async () => {};
  const server = createDashboard(f.manager, 'token');
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  try {
    const t = await root(f);
    await until(() => f.store.taskRecord(t.id)?.state === 'waiting');
    const current = f.store.taskRecord(t.id)!;
    current.automaticTurns = 40;
    current.state = 'queued';
    f.store.saveTask(current);
    const job = f.store.enqueueTask(t.id, `${t.id}:automatic:visible`, '保留工作');
    f.manager.tasks.kick();
    await until(() => f.store.taskJobs().find((j) => j.id === job.id)?.state === 'held');
    assert.equal(f.store.taskRecord(t.id)?.state, 'waiting');
    for (const path of ['/api/state', '/api/tasks']) {
      const response = await fetch(base + path, { headers: { Authorization: 'Bearer token' } });
      assert.equal(response.status, 200);
      const body = (await response.json()) as any;
      assert.equal(body.tasks.find((task: any) => task.id === t.id).heldJobs, 1);
    }
    const session = f.store.get(t.sessionId!)!;
    const board = f.manager.tasks.board(session.id)!;
    assert.equal(board.current.heldJobs, 1);
    const card = larkSessionCard({
      session,
      card: {
        id: randomUUID(),
        sessionId: session.id,
        delivery: 'sent',
        revision: 1,
        view: 'status',
      },
      active: false,
      current: true,
      events: [],
      taskBoard: board,
    });
    assert.match(JSON.stringify(card), /1 项暂存工作/);
    assert.match(JSON.stringify(card), /task-resume/);
    assert.equal('heldJobs' in f.store.taskRecord(t.id)!, false);

    const response = await fetch(`${base}/api/tasks/${t.id}/resume`, {
      method: 'POST',
      headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
      body: '{}',
    });
    assert.equal(response.status, 200);
    await until(() => f.store.taskJobs().find((j) => j.id === job.id)?.state === 'done');
    assert.equal(f.store.taskRecord(t.id)?.automaticTurns, 1);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    await f.cleanup();
  }
});

test('restart removes only legacy turn-limit blocks and parks their unstarted backlog', async () => {
  const f = fixture();
  let reopened: Store | undefined;
  try {
    const limited = await root(f),
      failed = await root(f, '失败任务'),
      paused = await root(f, '暂停任务'),
      interrupted = await root(f, '中断任务'),
      heldTask = await root(f, '新预算暂存任务');
    await f.manager.close();
    const previous = f.store.taskRecord(limited.id)!;
    previous.autoTurns = 40;
    previous.state = 'blocked';
    previous.error = '自动执行已达到 40 轮上限，请人工检查任务范围。';
    f.store.saveTask(previous);
    const untouched = f.store.taskRecord(failed.id)!;
    untouched.state = 'blocked';
    untouched.error = '本轮未完成；使用 /tab task-resume 继续，不会自动重跑。';
    f.store.saveTask(untouched);
    const old = f.store.enqueueTask(limited.id, `${limited.id}:user:previous`, '旧输入未执行');
    for (const [item, state] of [
      [paused, 'paused'],
      [interrupted, 'blocked'],
    ] as const) {
      const current = f.store.taskRecord(item.id)!;
      current.state = state;
      current.autoTurns = 40;
      current.error = previous.error;
      f.store.saveTask(current);
    }
    const running = f.store.enqueueTask(
      interrupted.id,
      `${interrupted.id}:interrupted`,
      '不可重放的执行',
    );
    running.state = 'running';
    f.store.saveTaskJob(running);
    const current = f.store.taskRecord(heldTask.id)!;
    current.state = 'waiting';
    current.automaticTurns = 40;
    f.store.saveTask(current);
    const held = f.store.enqueueTask(
      current.id,
      `${current.id}:automatic:held`,
      '新预算暂存的工作',
    );
    held.state = 'held';
    held.holdReason = 'automatic_budget';
    f.store.saveTaskJob(held);
    reopened = new Store(f.config.dataDir);
    assert.equal(reopened.taskRecord(limited.id)?.state, 'waiting');
    assert.equal(reopened.taskRecord(limited.id)?.error, undefined);
    assert.equal(reopened.taskRecord(limited.id)?.autoTurns, 40);
    const kept = reopened.taskJobs().find((job) => job.id === old.id)!;
    assert.equal(kept.state, 'held');
    assert.equal(kept.holdReason, 'legacy_turn_limit');
    assert.equal(kept.text, old.text);
    assert.equal(reopened.taskRecord(failed.id)?.state, 'blocked');
    assert.equal(reopened.taskRecord(failed.id)?.error, untouched.error);
    assert.equal(reopened.taskRecord(paused.id)?.state, 'paused');
    assert.equal(reopened.taskRecord(paused.id)?.error, previous.error);
    assert.equal(reopened.taskRecord(interrupted.id)?.state, 'blocked');
    assert.match(reopened.taskRecord(interrupted.id)?.error ?? '', /服务重启/);
    assert.equal(reopened.taskJobs().find((j) => j.id === running.id)?.state, 'interrupted');
    assert.equal(reopened.taskRecord(current.id)?.automaticTurns, 40);
    assert.deepEqual(
      reopened.taskJobs().find((j) => j.id === held.id),
      held,
    );
    reopened.close();
    reopened = new Store(f.config.dataDir);
    assert.deepEqual(
      reopened.taskJobs().find((j) => j.id === old.id),
      kept,
      'migration is idempotent',
    );
    assert.deepEqual(
      reopened.taskJobs().find((j) => j.id === held.id),
      held,
    );
  } finally {
    reopened?.close();
    await f.cleanup();
  }
});

test('with automatic acceptance disabled, a child result stays local until explicitly sent', async () => {
  const f = fixture();
  f.config.taskAcceptance = { enabled: false, maxAttempts: 2, maxReworks: 2 };
  f.agent.handler = async (run) => {
    if (f.manager.tasks.forSession(run.session.id)?.parentId)
      f.manager.tasks.report(run.session.id, result('临时文件盘点'));
  };
  try {
    const t = await root(f);
    await until(() => f.store.taskRecord(t.id)?.state === 'waiting');
    const c = await f.manager.tasks.createChild(t.sessionId!, child('inventory'));
    await until(() => f.store.reports.task(c.id, 1)?.state === 'ready');
    await f.manager.idle();
    assert.equal(f.store.taskRecord(c.id)?.state, 'review');
    assert.equal(f.store.taskJobs().filter((j) => j.taskId === t.id).length, 1);
    assert.equal(f.agent.inputs.filter((r) => r.session.id === t.sessionId).length, 1);

    await f.manager.receive({ ...incoming('/tab topic-report 旧命令'), route: c.route });
    assert.equal(f.store.taskJobs().filter((j) => j.taskId === t.id).length, 1);
    const send = async () => f.manager.receive({ ...incoming('/tab report send'), route: c.route });
    await send();
    await until(() =>
      f.agent.inputs.some(
        (r) => r.session.id === t.sessionId && r.text.startsWith('【tab-ai 子任务结果'),
      ),
    );
    await f.manager.idle();
    await send();
    await f.manager.idle();
    assert.equal(f.store.taskJobs().filter((j) => j.taskId === t.id).length, 2);
    assert.equal(f.agent.inputs.filter((r) => r.session.id === t.sessionId).length, 2);

    f.manager.closeSession(c.sessionId!);
    await until(() => f.store.reports.list(c.sessionId!)[0]?.notifications?.length! > 0);
    const notice = f.store.reports.list(c.sessionId!)[0]!.notifications!;
    assert.deepEqual(
      notice.map((n) => n.role),
      ['source'],
    );
  } finally {
    await f.cleanup();
  }
});

test('an explicit natural-language request sends a saved report from a DingTalk virtual child', async () => {
  const request = '把当前报告回传给父会话';
  const f = fixture({
    async classify(input) {
      if (input.text === request) assert.equal(input.topicContext?.canReport, true);
      return {
        action: input.text === request ? 'report_to_main' : 'continue',
        task: null,
        agent: null,
        workspace: null,
        instructions: null,
      };
    },
  });
  f.config.taskAcceptance = { enabled: false, maxAttempts: 2, maxReworks: 2 };
  f.config.channels = [
    {
      id: f.channel.id,
      type: 'dingtalk',
      allowedUsers: ['alice'],
      clientIdEnv: 'ID',
      clientSecretEnv: 'SECRET',
    },
  ];
  f.agent.handler = async (run) => {
    if (f.manager.tasks.forSession(run.session.id)?.parentId)
      f.manager.tasks.progress(run.session.id, '盘点进行中');
  };
  try {
    const source = f.store.create(
      { ...incoming('', 'alice', '').route, platform: 'dingtalk' },
      'codex',
      f.dir,
    );
    const t = await f.manager.createTask({
      sourceSessionId: source.id,
      key: 'ding-report',
      title: '主任务',
      objective: '目标',
      workspace: 'default',
    });
    await until(() => f.store.taskRecord(t.id)?.state === 'waiting');
    const c = await f.manager.tasks.createChild(t.sessionId!, child('dingchild'));
    await until(() => f.store.taskRecord(c.id)?.state === 'waiting');
    await f.manager.idle();
    assert.equal(
      f.channel.sent.filter(
        (s) => s.message.route.thread === t.route.thread && s.text.includes('盘点进行中'),
      ).length,
      0,
    );
    await f.manager.receive({ ...incoming(request), route: c.route, direct: true });
    await until(() =>
      f.agent.inputs.some(
        (r) =>
          r.session.id === t.sessionId && r.text.startsWith('【tab-ai 用户明确要求汇报阶段进度'),
      ),
    );
    assert.equal(f.agent.inputs.filter((r) => r.session.id === c.sessionId).length, 1);
  } finally {
    await f.cleanup();
  }
});

test('a queued task progress report cannot outlive a newer progress, source rebinding, or cancellation', async () => {
  for (const change of ['new progress', 'rebinding', 'cancellation']) {
    const f = fixture();
    let release: (() => void) | undefined;
    f.agent.handler = async (run) => {
      if (run.text.startsWith('hold parent'))
        await new Promise<void>((resolve) => {
          release = resolve;
        });
    };
    try {
      const t = await root(f);
      await until(() => f.store.taskRecord(t.id)?.state === 'waiting');
      const c = await f.manager.tasks.createChild(t.sessionId!, {
        ...child('progress'),
        start: false,
      });
      await f.manager.receive({ ...incoming('hold parent'), route: t.route });
      await until(() => !!release);
      const send = () =>
        f.manager.receive({ ...incoming('/tab report send 旧进度'), route: c.route });
      await send();
      await send();
      if (change === 'new progress') f.manager.tasks.progress(c.sessionId!, '新进度');
      else if (change === 'rebinding') f.store.create(c.route, 'codex', f.dir);
      else f.manager.tasks.cancel(c.id);
      release!();
      await f.manager.idle();
      await until(() =>
        f.store
          .taskJobs()
          .filter((j) => j.parentReport)
          .every((j) => j.state !== 'pending'),
      );
      assert.deepEqual(
        f.store
          .taskJobs()
          .filter((j) => j.parentReport)
          .map((j) => j.state),
        ['cancelled'],
      );
      assert.ok(
        !f.agent.inputs.some((r) => r.text.startsWith('【tab-ai 用户明确要求汇报阶段进度')),
      );
    } finally {
      release?.();
      await f.cleanup();
    }
  }
});

test('explicitly resending an accepted child report cannot demote the completed parent', async () => {
  const f = fixture();
  f.agent.handler = async () => {};
  try {
    const t = await root(f);
    await until(() => f.store.taskRecord(t.id)?.state === 'waiting');
    const c = await f.manager.tasks.createChild(t.sessionId!, { ...child('accept'), start: false });
    f.manager.tasks.report(c.sessionId!, result('子任务成果'));
    f.manager.tasks.review(t.sessionId!, c.id, 1, true, '通过');
    const previous = f.manager.tasks.report(t.sessionId!, result('父任务成果'));
    previous.autoTurns = 40;
    previous.automaticTurns = 40;
    f.store.saveTask(previous);
    await f.manager.receive({ ...incoming('/tab report send'), route: c.route });
    await until(() => f.store.taskJobs().some((j) => j.parentReport && j.state === 'done'));
    await f.manager.idle();
    const current = f.store.taskRecord(t.id)!;
    assert.equal(current.state, 'completed');
    assert.equal(current.revision, previous.revision);
    assert.deepEqual(current.result, previous.result);
    assert.equal(
      current.automaticTurns,
      0,
      'an explicitly requested report is exempt and resets the budget',
    );
  } finally {
    await f.cleanup();
  }
});

test('a cancelled final delivery can be requested again after the source binding is restored', async () => {
  const f = fixture();
  let release: (() => void) | undefined;
  f.agent.handler = async (run) => {
    if (run.text.startsWith('hold parent'))
      await new Promise<void>((resolve) => {
        release = resolve;
      });
  };
  try {
    const t = await root(f);
    await until(() => f.store.taskRecord(t.id)?.state === 'waiting');
    const c = await f.manager.tasks.createChild(t.sessionId!, { ...child('retry'), start: false });
    f.manager.tasks.report(c.sessionId!, result('子任务成果'));
    await f.manager.receive({ ...incoming('hold parent'), route: t.route });
    await until(() => !!release);
    const send = () => f.manager.receive({ ...incoming('/tab report send'), route: c.route });
    await send();
    f.store.create(c.route, 'codex', f.dir);
    release!();
    await until(() => f.store.taskJobs().some((j) => j.parentReport && j.state === 'cancelled'));
    f.store.bind(f.store.get(c.sessionId!)!);
    await send();
    await until(() => f.store.taskJobs().some((j) => j.parentReport && j.state === 'done'));
    assert.equal(f.agent.inputs.filter((r) => r.text.startsWith('【tab-ai 子任务结果')).length, 1);
  } finally {
    release?.();
    await f.cleanup();
  }
});

test('a sent progress report does not suppress a different final close report', async () => {
  const f = fixture();
  f.agent.handler = async () => {};
  try {
    const t = await root(f);
    await until(() => f.store.taskRecord(t.id)?.state === 'waiting');
    const c = await f.manager.tasks.createChild(t.sessionId!, { ...child('staged'), start: false });
    f.manager.tasks.progress(c.sessionId!, '阶段进度');
    f.manager.tasks.report(c.sessionId!, result('最终成果'));
    await f.manager.receive({ ...incoming('/tab report send 阶段进度'), route: c.route });
    await until(() => f.store.taskJobs().some((j) => j.parentReport && j.state === 'done'));
    f.manager.closeSession(c.sessionId!);
    await until(() => Boolean(f.store.reports.list(c.sessionId!)[0]?.notifications?.length));
    assert.deepEqual(
      f.store.reports.list(c.sessionId!)[0]!.notifications!.map((n) => n.role),
      ['source', 'parent'],
    );
  } finally {
    await f.cleanup();
  }
});

test('creation is idempotent while concurrent, invalid dependencies denied and plain turn end is not completion', async () => {
  const f = fixture();
  f.agent.handler = async () => {};
  try {
    const t = await root(f);
    await until(() => f.store.taskRecord(t.id)?.state === 'waiting');
    const [a, b] = await Promise.all([
      f.manager.tasks.createChild(t.sessionId!, child('same')),
      f.manager.tasks.createChild(t.sessionId!, child('same')),
    ]);
    assert.equal(a.id, b.id);
    assert.equal(f.manager.tasks.tree(t).length, 2);
    await assert.rejects(
      f.manager.tasks.createChild(t.sessionId!, { ...child('invalid'), dependencies: [t.id] }),
      /同级/,
    );
    assert.throws(() => f.manager.tasks.report(t.sessionId!, result('提前结束')), /先验收/);
    await until(() => f.store.taskRecord(a.id)?.state === 'waiting');
    assert.notEqual(f.store.taskRecord(a.id)?.state, 'completed');
  } finally {
    await f.cleanup();
  }
});

test('dependency starts only after reviewed success, rework reuses child native session', async () => {
  const f = fixture();
  f.config.maxConcurrentRuns = 1;
  let aRuns = 0,
    childA = '';
  f.agent.handler = async (run) => {
    const t = f.manager.tasks.forSession(run.session.id)!;
    run.hooks.nativeId('native-' + run.session.id);
    if (t.title === 'A') {
      aRuns++;
      f.manager.tasks.report(run.session.id, result('A v' + aRuns));
    } else if (t.title === 'B') {
      assert.match(run.text, /A v2/);
      f.manager.tasks.report(run.session.id, result('B'));
    }
  };
  try {
    const t = await root(f);
    await until(() => f.store.taskRecord(t.id)?.state === 'waiting');
    const a = await f.manager.tasks.createChild(t.sessionId!, child('A'));
    childA = a.sessionId!;
    const b = await f.manager.tasks.createChild(t.sessionId!, {
      ...child('B'),
      dependencies: [a.id],
    });
    await until(() => f.store.taskRecord(a.id)?.state === 'review');
    await f.manager.idle();
    assert.equal(f.store.taskRecord(b.id)?.state, 'queued');
    f.manager.tasks.review(t.sessionId!, a.id, 1, false, '补充验证');
    await until(() => f.store.taskRecord(a.id)?.revision === 2);
    await f.manager.idle();
    assert.throws(() => f.manager.tasks.review(t.sessionId!, a.id, 1, true, ''), /已变化/);
    f.manager.tasks.review(t.sessionId!, a.id, 2, true, '已核验');
    await until(() => f.store.taskRecord(b.id)?.state === 'review');
    assert.equal(f.store.get(childA)?.nativeId, 'native-' + childA);
    assert.equal(aRuns, 2);
  } finally {
    await f.cleanup();
  }
});

test('native questions stay in the child topic and answers settle original child only', async () => {
  const f = fixture();
  let delivered: any;
  let answer: any;
  Object.assign(f.channel, {
    sendInteraction: async (message: any, request: any, submit: any) => {
      delivered = { message, request, submit };
      return { close: async () => {} };
    },
  });
  f.agent.handler = async (run) => {
    const t = f.manager.tasks.forSession(run.session.id)!;
    if (t.parentId)
      answer = await run.hooks.ask(
        {
          kind: 'question',
          title: '选择风格',
          detail: '',
          questions: [
            { id: 'style', question: '风格？', options: ['简洁', '活泼'], allowOther: false },
          ],
        },
        run.signal,
      );
  };
  try {
    const t = await root(f);
    await until(() => f.store.taskRecord(t.id)?.state === 'waiting');
    const c = await f.manager.tasks.createChild(t.sessionId!, {
      ...child('question'),
      title: '提问',
    });
    await until(() => !!delivered);
    assert.equal(delivered.message.route.thread, f.store.get(c.sessionId!)!.route.thread);
    assert.equal(delivered.request.sessionId, c.sessionId);
    assert.throws(() => delivered.submit('bob', { answers: { style: ['简洁'] } }), /无权/);
    await f.manager.receive({
      ...incoming(`/tab answer ${delivered.request.id} {"style":["简洁"]}`),
      route: f.store.get(c.sessionId!)!.route,
    });
    await until(() => !!answer);
    assert.deepEqual(answer, { answers: { style: ['简洁'] } });
  } finally {
    await f.cleanup();
  }
});

for (const kind of ['question', 'approval', 'idle', 'total'] as const)
  test(`a ${kind} timeout leaves the task tree ready to continue without replay`, async () => {
    const f = fixture();
    f.config.interactionTimeoutMs = 35;
    f.config.turnIdleTimeoutMs = kind === 'idle' ? 400 : 5000;
    f.config.turnTimeoutMs = kind === 'total' ? 400 : 5000;
    let answered = false;
    f.agent.handler = async (run) => {
      const task = f.manager.tasks.forSession(run.session.id)!;
      if (task.parentId) {
        f.manager.tasks.report(run.session.id, result('子任务成果'));
      } else if (run.text.startsWith('任务：主任务\n')) {
        await f.manager.tasks.createChild(run.session.id, {
          ...child('development'),
          start: false,
        });
        if (kind === 'idle' || kind === 'total') {
          run.hooks.tool?.({ id: 'work', name: 'work', status: 'running' });
          await new Promise<void>((resolve) =>
            run.signal.addEventListener('abort', () => resolve(), { once: true }),
          );
        } else {
          await run.hooks.ask(
            {
              kind,
              title: '选择验收范围',
              detail: '',
              questions: [{ id: 'scope', question: '验收范围？', options: ['A', 'B'] }],
            },
            run.signal,
          );
          answered = true;
        }
      }
    };
    try {
      const t = await root(f);
      await until(() =>
        f.store
          .events(t.sessionId!)
          .some(
            (e) =>
              e.type ===
              (kind === 'idle' || kind === 'total' ? 'turn_timeout' : 'interaction_timeout'),
          ),
      );
      await f.manager.idle();
      assert.equal(f.store.taskRecord(t.id)?.state, 'waiting');
      assert.equal(f.store.get(t.sessionId!)?.status, 'idle');
      assert.equal(f.store.taskJobs().find((j) => j.taskId === t.id)?.state, 'done');
      assert.equal(f.manager.interactions().length, 0);
      assert.equal(answered, false);
      const run = f.store
        .events(t.sessionId!)
        .filter((e) => e.type === 'agent_run')
        .at(-1);
      assert.ok(run);
      assert.equal(
        JSON.parse(run.text).status,
        kind === 'idle' || kind === 'total' ? 'interrupted' : 'failed',
      );

      const c = f.manager.tasks.tree(t).find((task) => task.parentId === t.id)!;
      await f.manager.receive({ ...incoming('启动子任务开发'), route: c.route });
      await until(() => f.store.taskRecord(c.id)?.state === 'review');
      await f.manager.idle();
      await f.manager.receive({ ...incoming('/tab report send'), route: c.route });
      await until(() =>
        f.agent.inputs.some(
          (run) => run.session.id === t.sessionId && run.text.includes('子任务成果'),
        ),
      );
      await f.manager.idle();
      await f.manager.receive({ ...incoming('继续整理父任务'), route: t.route });
      await until(() => f.agent.inputs.some((run) => run.text.startsWith('继续整理父任务')));
      await f.manager.idle();
      assert.equal(f.store.taskRecord(c.id)?.state, 'review');
      assert.equal(f.store.taskRecord(t.id)?.state, 'waiting');
      const parentInputs = f.agent.inputs.filter(
        (run) => run.session.id === t.sessionId && !run.text.includes('"type":"child_ready"'),
      );
      assert.equal(parentInputs.length, 3);
      assert.match(parentInputs[2]!.text, /^继续整理父任务/);
    } finally {
      await f.cleanup();
    }
  });

for (const kind of ['approval', 'idle', 'total'] as const)
  test(`a child ${kind} timeout dispatches queued new input and reports to its parent`, async () => {
    const f = fixture();
    f.config.interactionTimeoutMs = 150;
    f.config.turnIdleTimeoutMs = kind === 'idle' ? 400 : 5000;
    f.config.turnTimeoutMs = kind === 'total' ? 400 : 5000;
    let childRuns = 0;
    let approved = false;
    f.agent.handler = async (run) => {
      const task = f.manager.tasks.forSession(run.session.id)!;
      if (!task.parentId) {
        if (run.text.startsWith('任务：主任务\n'))
          await f.manager.tasks.createChild(run.session.id, {
            ...child('development'),
            start: false,
          });
        return;
      }
      if (++childRuns > 1) {
        f.manager.tasks.report(run.session.id, result('超时后的子任务成果'));
        return;
      }
      if (kind === 'approval') {
        await run.hooks.ask({ kind: 'approval', title: '确认执行', detail: 'work' }, run.signal);
        approved = true;
      } else {
        run.hooks.tool?.({ id: 'work', name: 'work', status: 'running' });
        await new Promise<void>((resolve) =>
          run.signal.addEventListener('abort', () => resolve(), { once: true }),
        );
      }
    };
    try {
      const t = await root(f);
      await until(() => f.store.taskRecord(t.id)?.state === 'waiting');
      const c = f.manager.tasks.tree(t).find((task) => task.parentId === t.id)!;
      await f.manager.receive({ ...incoming('启动子任务'), route: c.route });
      await until(() => childRuns === 1);
      await f.manager.receive({ ...incoming('继续，先核对已有结果'), route: c.route });
      await until(() => f.store.taskRecord(c.id)?.state === 'review');
      await f.manager.idle();
      await f.manager.receive({ ...incoming('/tab report send'), route: c.route });
      await until(() =>
        f.agent.inputs.some(
          (run) => run.session.id === t.sessionId && run.text.includes('超时后的子任务成果'),
        ),
      );
      await f.manager.idle();
      assert.equal(approved, false);
      assert.equal(childRuns, 2);
      assert.equal(f.store.taskRecord(t.id)?.state, 'waiting');
      assert.equal(f.store.taskRecord(c.id)?.state, 'review');
      assert.equal(f.store.get(c.sessionId!)?.status, 'idle');
      assert.equal(f.manager.interactions().length, 0);
      assert.ok(
        f.store
          .taskJobs()
          .filter((job) => job.taskId === c.id)
          .every((job) => job.state === 'done'),
      );
      assert.ok(!f.store.taskJobs().some((job) => job.key.includes(':failure:')));
      assert.match(
        f.agent.inputs.filter((run) => run.session.id === c.sessionId)[1]!.text,
        /^继续，先核对已有结果/,
      );
    } finally {
      await f.cleanup();
    }
  });

test('user task inputs queue during a turn and target exact task; unrelated user cannot redirect', async () => {
  const f = fixture();
  let release!: () => void,
    seen = 0;
  f.agent.handler = async () => {
    if (++seen === 1)
      await new Promise<void>((r) => {
        release = r;
      });
  };
  try {
    const t = await root(f);
    await until(() => !!release);
    await f.manager.receive({ ...incoming('新要求'), route: t.route });
    assert.equal(f.agent.inputs.length, 1);
    await f.manager.receive({
      ...incoming(`/tab task-to ${t.id.slice(0, 8)} 越权`, 'bob', ''),
      route: { ...t.route, sender: 'bob', thread: '' },
    });
    assert.match(f.channel.sent.at(-1)!.text, /属于你的/);
    release();
    await until(() => seen === 2);
    assert.equal(f.agent.inputs[1]?.text.split('\n\n【任务分支索引')[0], '新要求');
    assert.equal(f.agent.inputs[1]?.session.id, t.sessionId);
  } finally {
    release?.();
    await f.cleanup();
  }
});

test('closing a task during final delivery keeps the active job interrupted', async () => {
  const f = fixture();
  let release: (() => void) | undefined;
  const send = f.channel.send.bind(f.channel);
  f.channel.send = async (message, text) => {
    if (text.includes('agent 没有返回文本'))
      await new Promise<void>((resolve) => {
        release = resolve;
      });
    await send(message, text);
  };
  f.agent.handler = async () => {};
  try {
    const t = await root(f);
    await until(() => !!release);
    f.manager.closeSession(t.sessionId!);
    release!();
    await f.manager.idle();
    assert.equal(f.store.get(t.sessionId!)?.status, 'closed');
    assert.equal(f.store.taskRecord(t.id)?.state, 'paused');
    assert.equal(f.store.taskJobs().find((j) => j.taskId === t.id)?.state, 'interrupted');
  } finally {
    release?.();
    await f.cleanup();
  }
});

for (const kind of ['question', 'approval', 'idle', 'total'] as const)
  test(`stopping during ${kind} timeout finalization interrupts the task instead of dispatching queued input`, async () => {
    const f = fixture();
    f.config.interactionTimeoutMs = 35;
    f.config.turnIdleTimeoutMs = kind === 'idle' ? 400 : 5000;
    f.config.turnTimeoutMs = kind === 'total' ? 400 : 5000;
    let release: (() => void) | undefined;
    const send = f.channel.send.bind(f.channel);
    f.channel.send = async (message, text) => {
      if (text === '准备提问')
        await new Promise<void>((resolve) => {
          release = resolve;
        });
      await send(message, text);
    };
    f.agent.handler = async (run) => {
      if (!run.text.startsWith('任务：主任务\n')) return;
      // TurnDeadline has already captured the short execution budget. Keep
      // message delivery on the normal budget so its timeout cannot release
      // the finalization gate before this test explicitly stops the turn.
      f.config.turnTimeoutMs = 5000;
      run.hooks.text('准备提问');
      if (kind === 'idle' || kind === 'total') {
        await new Promise<void>((resolve) =>
          run.signal.addEventListener('abort', () => resolve(), { once: true }),
        );
        return;
      }
      await run.hooks.ask(
        {
          kind,
          title: '确认范围',
          detail: '',
          questions: [{ id: 'scope', question: '范围？' }],
        },
        run.signal,
      );
    };
    try {
      const t = await root(f);
      await until(() => !!release && f.store.events(t.sessionId!).some((e) => e.type === 'error'));
      await f.manager.receive({ ...incoming('后续补充'), route: t.route });
      assert.equal(f.agent.inputs.length, 1);
      assert.deepEqual(
        f.store
          .taskJobs()
          .filter((job) => job.taskId === t.id)
          .map((job) => job.state),
        ['running', 'pending'],
      );
      f.manager.stop(t.sessionId!);
      release!();
      await f.manager.idle();
      assert.equal(f.store.get(t.sessionId!)?.status, 'interrupted');
      assert.equal(f.store.taskRecord(t.id)?.state, 'blocked');
      assert.deepEqual(
        f.store
          .taskJobs()
          .filter((j) => j.taskId === t.id)
          .map((j) => j.state),
        ['interrupted', 'pending'],
      );
      assert.equal(f.agent.inputs.length, 1);
    } finally {
      release?.();
      await f.cleanup();
    }
  });

test('pause/cancel prevent dispatch; restart never replays in-flight side effects', async () => {
  const f = fixture();
  let started = false;
  f.agent.handler = async (run) => {
    started = true;
    await new Promise<void>((_, reject) =>
      run.signal.addEventListener('abort', () => reject(new Error('abort')), { once: true }),
    );
  };
  let reopened: Store | undefined;
  try {
    const t = await root(f);
    await until(() => started);
    f.manager.tasks.pause(t.id);
    await f.manager.idle();
    assert.equal(f.store.taskRecord(t.id)?.state, 'paused');
    assert.ok(f.store.taskJobs().some((j) => j.state === 'interrupted'));
    f.manager.tasks.cancel(t.id);
    assert.equal(f.store.taskRecord(t.id)?.state, 'cancelled');
    assert.throws(() => f.manager.tasks.resume(t.id), /已取消/);
    const task = f.store.taskRecord(t.id)!;
    task.state = 'running';
    f.store.saveTask(task);
    const job = f.store.enqueueTask(t.id, 'crash', 'dangerous original input');
    job.state = 'running';
    f.store.saveTaskJob(job);
    await f.manager.close();
    reopened = new Store(f.config.dataDir);
    assert.equal(reopened.taskJobs().find((j) => j.key === 'crash')?.state, 'interrupted');
    assert.equal(reopened.taskRecord(t.id)?.state, 'blocked');
  } finally {
    reopened?.close();
    await f.cleanup();
  }
});

test('per-turn MCP capability requires exact token, limits tools to caller and revokes on close', async () => {
  const f = fixture();
  f.agent.handler = async () => {};
  let bridge: Awaited<ReturnType<typeof taskBridge>> | undefined;
  const client = new Client({ name: 'task-test', version: '1' });
  try {
    const t = await root(f);
    await until(() => f.store.taskRecord(t.id)?.state === 'waiting');
    bridge = await taskBridge(f.manager.tasks, t.sessionId!, new AbortController().signal);
    assert.equal((await fetch(bridge.url, { method: 'POST', body: '{}' })).status, 401);
    await client.connect(
      new StreamableHTTPClientTransport(new URL(bridge.url), {
        requestInit: { headers: { Authorization: `Bearer ${bridge.token}` } },
      }),
    );
    const tools = await client.listTools();
    assert.equal(tools.tools.length, 10);
    assert.ok(tools.tools.some((t) => t.name === 'task_diagnose'));
    assert.ok(tools.tools.some((t) => t.name === 'task_recover'));
    assert.ok(tools.tools.some((t) => t.name === 'task_report_read'));
    assert.ok(tools.tools.some((t) => t.name === 'task_experience'));
    const made = await client.callTool({ name: 'task_create', arguments: child('MCP') });
    assert.equal(made.isError, undefined);
    assert.equal(f.manager.tasks.tree(t).length, 2);
    const forged = await client.callTool({
      name: 'task_review',
      arguments: { taskId: t.id, revision: 1, accept: true, feedback: '' },
    });
    assert.equal(forged.isError, true);
    await client.close();
    await bridge.close();
    await assert.rejects(
      fetch(bridge.url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${bridge.token}` },
        body: '{}',
      }),
    );
  } finally {
    await client.close();
    await bridge?.close();
    await f.cleanup();
  }
});

test('new task semantic extraction requires current explicit goal and does not borrow main history', () => {
  const decision = {
    action: 'new_task',
    task: '写方案并拆分子任务',
    agent: null,
    workspace: null,
    instructions: null,
    management: null,
  };
  assert.equal(
    validateTopicDecision(decision, {
      text: '新建任务：写方案并拆分子任务',
      recentUserMessages: ['secret'],
    }).action,
    'new_task',
  );
  assert.throws(
    () =>
      validateTopicDecision(
        { ...decision, task: 'secret' },
        { text: '新建任务，继续刚才的', recentUserMessages: ['secret'] },
      ),
    /current objective/,
  );
});

test('task tree is rendered in session card and failed creation is never duplicated after ambiguous delivery', async () => {
  const { larkSessionCard } = await import('../src/channels/lark-session-card.js');
  const f = fixture();
  f.agent.handler = async () => {};
  try {
    const task = await root(f);
    await until(() => f.store.taskRecord(task.id)?.state === 'waiting');
    const childTask = await f.manager.tasks.createChild(task.sessionId!, child('visible'));
    const session = f.store.get(task.sessionId!)!;
    const card = larkSessionCard({
      session,
      card: {
        id: randomUUID(),
        sessionId: session.id,
        delivery: 'sent',
        revision: 1,
        view: 'status',
      },
      active: false,
      current: true,
      events: [],
      taskBoard: f.manager.tasks.board(session.id),
    });
    assert.match(JSON.stringify(card), /tab-ai 任务树/);
    assert.match(JSON.stringify(card), /visible/);
    f.channel.createTopic = async () => {
      throw new Error('投递未知');
    };
    const pending = await f.manager.tasks.createChild(task.sessionId!, {
      ...child('ambiguous'),
      start: false,
    });
    const again = await f.manager.tasks.createChild(task.sessionId!, child('ambiguous'));
    assert.equal(again.id, pending.id);
    assert.equal(again.state, 'waiting');
    assert.equal(f.store.get(again.sessionId!)!.imEntry!.state, 'unknown');
    assert.equal(f.manager.tasks.tree(task).length, 3);
    assert.equal(f.store.taskRecord(childTask.id)?.parentId, task.id);
  } finally {
    await f.cleanup();
  }
});

test('cancellation during remote topic creation does not resurrect the task or run its agent', async () => {
  const f = fixture();
  let release!: () => void;
  let parentId = '';
  f.agent.handler = async () => {};
  try {
    const t = await root(f);
    parentId = t.id;
    await until(() => f.store.taskRecord(t.id)?.state === 'waiting');
    const create = f.channel.createTopic.bind(f.channel);
    f.channel.createTopic = async (m, title) => {
      await new Promise<void>((r) => {
        release = r;
      });
      return create(m, title);
    };
    const pending = f.manager.tasks.createChild(t.sessionId!, child('cancel-race'));
    await until(() => !!release);
    f.manager.tasks.cancel(parentId);
    release();
    const c = await pending;
    assert.equal(c.state, 'cancelled');
    assert.equal(f.store.get(c.sessionId!)?.status, 'closed');
    assert.equal(f.agent.inputs.length, 1);
  } finally {
    release?.();
    await f.cleanup();
  }
});

test('task HTTP API authenticates and resumes normal user input without modifying unrelated main session', async () => {
  const { createDashboard } = await import('../src/web/server.js');
  const f = fixture();
  f.agent.handler = async () => {};
  const server = createDashboard(f.manager, 'token');
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const request = (path: string, data: unknown, auth = true) =>
    fetch(base + path, {
      method: 'POST',
      headers: auth ? { Authorization: 'Bearer token' } : {},
      body: JSON.stringify(data),
    });
  try {
    const source = f.store.create(incoming('', 'alice', '').route, 'codex', f.dir);
    const input = {
      sourceSessionId: source.id,
      key: 'http',
      title: 'HTTP任务',
      objective: '做一个小任务',
    };
    assert.equal((await request('/api/tasks', input, false)).status, 401);
    const response = await request('/api/tasks', input);
    assert.equal(response.status, 201);
    const t = (await response.json()) as any;
    const duplicate = (await (await request('/api/tasks', input)).json()) as any;
    assert.equal(t.id, duplicate.id);
    await until(() => f.store.taskRecord(t.id)?.state === 'waiting');
    assert.equal(
      (await request(`/api/tasks/${t.id}/message`, { text: '补充目标', key: 'one' })).status,
      200,
    );
    await until(() => f.agent.inputs.length === 2);
    assert.equal(f.store.current(source.route)?.id, source.id);
    assert.equal((await request(`/api/tasks/${t.id}/cancel`, {})).status, 200);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    await f.cleanup();
  }
});

test('resuming a child under a paused parent leaves its persisted state unchanged', async () => {
  const f = fixture();
  f.agent.handler = async () => {};
  try {
    const t = await root(f);
    await until(() => f.store.taskRecord(t.id)?.state === 'waiting');
    const c = await f.manager.tasks.createChild(t.sessionId!, child('paused-child'));
    await until(() => f.store.taskRecord(c.id)?.state === 'waiting');
    await f.manager.idle();
    f.manager.tasks.pause(c.id);
    f.manager.tasks.pause(t.id);
    assert.throws(() => f.manager.tasks.resume(c.id), /不可执行/);
    assert.equal(f.store.taskRecord(c.id)?.state, 'paused');
  } finally {
    await f.cleanup();
  }
});

test('all task depths inherit root workspace and see the same files without sharing native context', async () => {
  const { writeFileSync, readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  const f = fixture();
  f.agent.handler = async (run) => {
    run.hooks.nativeId('native-' + run.session.id);
  };
  try {
    const t = await root(f);
    await until(() => f.store.taskRecord(t.id)?.state === 'waiting');
    const { workspaceMode, ...input } = child('child');
    const c = await f.manager.tasks.createChild(t.sessionId!, input);
    await until(() => f.store.taskRecord(c.id)?.state === 'waiting');
    const g = await f.manager.tasks.createChild(c.sessionId!, { ...input, key: 'grandchild' });
    await until(() => f.store.taskRecord(g.id)?.state === 'waiting');
    await f.manager.idle();
    const tree = f.manager.tasks.tree(t);
    assert.equal(tree.length, 3);
    assert.ok(
      tree.every(
        (x) => x.workspace === t.workspace && f.store.get(x.sessionId!)?.workspace === t.workspace,
      ),
    );
    assert.equal(new Set(tree.map((x) => f.store.get(x.sessionId!)!.nativeId)).size, 3);
    writeFileSync(join(c.workspace, 'shared.txt'), 'shared artifact');
    assert.equal(readFileSync(join(g.workspace, 'shared.txt'), 'utf8'), 'shared artifact');
    for (const mode of ['isolated', 'worktree'])
      await assert.rejects(
        f.manager.tasks.createChild(t.sessionId!, { ...input, key: mode, workspaceMode: mode }),
      );
    assert.equal(f.manager.tasks.tree(t).length, 3);
  } finally {
    await f.cleanup();
  }
});

test('Lark group runs nested tasks in sibling topics, returns results to parents and routes followups to existing task', async () => {
  const contexts: unknown[] = [];
  const f = fixture({
    async classify(input) {
      contexts.push(input.taskContext);
      return { action: 'continue', task: null, agent: null, workspace: null, instructions: null };
    },
  });
  let rootId = '';
  f.agent.handler = async (run) => {
    run.hooks.nativeId('native-' + run.session.id);
    const task = f.manager.tasks.forSession(run.session.id)!;
    if (run.text === '给当前任务补充验收说明') return;
    const own = f.manager.tasks.listForSession(run.session.id);
    const children = own.slice(1);
    if (task.title === 'leaf') {
      f.manager.tasks.report(run.session.id, result('leaf成果'));
      return;
    }
    if (!children.length) {
      await f.manager.tasks.createChild(run.session.id, {
        ...child(task.parentId ? 'leaf' : 'branch'),
        title: task.parentId ? 'leaf' : 'branch',
      });
      return;
    }
    for (const c of children)
      if (c.state === 'review')
        f.manager.tasks.review(run.session.id, c.id, c.revision, true, '核验通过');
    f.manager.tasks.report(run.session.id, result(task.parentId ? 'branch成果' : 'root成果'));
  };
  const group = (text: string, mentioned = true) => ({
    ...incoming(text, 'alice', ''),
    groupMessage: { mentioned },
  });
  try {
    await f.manager.receive(group('/tab task 群聊设计任务', false));
    assert.equal(f.store.taskRecords().length, 0);
    await f.manager.receive(group('/tab task 群聊设计任务'));
    for (const title of ['leaf', 'branch']) {
      await until(() =>
        f.store.taskRecords().some((t) => t.title === title && t.state === 'review'),
      );
      await f.manager.idle();
      const task = f.store.taskRecords().find((t) => t.title === title)!;
      await f.manager.receive({ ...group('/tab report send'), route: task.route });
    }
    await until(() => f.store.taskRecords().some((t) => !t.parentId && t.state === 'completed'));
    await f.manager.idle();
    const tree = f.store.taskRecords(),
      root = tree.find((t) => !t.parentId)!;
    rootId = root.id;
    assert.equal(tree.length, 3);
    assert.ok(tree.every((t) => t.state === 'completed'));
    assert.equal(new Set(tree.map((t) => t.route.thread)).size, 3);
    assert.ok(
      tree.every(
        (t) =>
          t.route.conversation === 'chat-1' &&
          t.route.sender === 'alice' &&
          t.workspace === root.workspace,
      ),
    );
    assert.ok(f.channel.sent.every((s) => s.message.route.conversation === 'chat-1'));
    const leaf = tree.find((t) => t.title === 'leaf')!,
      branch = tree.find((t) => t.title === 'branch')!;
    assert.ok(
      f.agent.inputs.some((r) => r.session.id === branch.sessionId && r.text.includes('leaf成果')),
    );
    assert.ok(
      f.agent.inputs.some((r) => r.session.id === root.sessionId && r.text.includes('branch成果')),
    );
    assert.ok(
      f.agent.inputs.some((r) => r.session.id === root.sessionId && r.text.includes('leaf成果')),
    ); // The root receives a read-only descendant index; acceptance still goes through the direct parent.
    await f.manager.receive({ ...group('给当前任务补充验收说明'), route: root.route });
    await until(() =>
      f.agent.inputs.some((r) => r.text.startsWith('给当前任务补充验收说明\n\n【任务分支索引')),
    );
    assert.deepEqual(contexts.at(-1), { role: 'root' });
    assert.equal(f.store.taskRecords().length, 3);
    await f.manager.receive({
      ...group(`/tab task-to ${root.id} 越权`),
      route: { ...root.route, sender: 'bob' },
    });
    assert.match(f.channel.sent.at(-1)!.text, /属于你的/);
  } finally {
    await f.cleanup();
  }
});

for (const change of ['input', 'report'] as const)
  test(`new descendant ${change} invalidates every ancestor result and revision`, async () => {
    const f = fixture();
    try {
      const rootSession = f.store.create(incoming('', 'alice', '').route, 'codex', f.dir),
        branchSession = f.store.create(incoming('', 'alice', 'branch').route, 'codex', f.dir),
        leafSession = f.store.create(incoming('', 'alice', 'leaf').route, 'codex', f.dir);
      branchSession.parentSessionId = rootSession.id;
      f.store.save(branchSession);
      leafSession.parentSessionId = branchSession.id;
      f.store.save(leafSession);
      f.manager.tasks.adoptSession(rootSession.id);
      for (const session of [rootSession, branchSession, leafSession]) {
        const t = f.store.taskRecord(session.id)!;
        t.state = 'completed';
        t.revision = 7;
        t.result = result('已验收的前一版');
        f.store.saveTask(t);
      }
      if (change === 'input') f.manager.tasks.enqueueUser(leafSession.id, '补充核验边界', 'next');
      else f.manager.tasks.report(leafSession.id, result('修订版成果'));
      for (const session of [rootSession, branchSession]) {
        const t = f.store.taskRecord(session.id)!;
        assert.equal(t.state, 'waiting');
        assert.equal(t.revision, 8);
        assert.equal(t.result, undefined);
      }
      assert.throws(
        () => f.manager.tasks.review(rootSession.id, branchSession.id, 7, true, '过时验收'),
        /报告已变化/,
      );
    } finally {
      await f.cleanup();
    }
  });

test('replaying a completed user input key does not reopen a task or invalidate its accepted result', async () => {
  const f = fixture();
  try {
    const s = f.store.create(incoming('', 'alice', '').route, 'codex', f.dir);
    const t = f.manager.tasks.adoptSession(s.id);
    const job = f.store.enqueueTask(t.id, `${t.id}:user:once`, '原任务');
    job.state = 'done';
    f.store.saveTaskJob(job);
    t.state = 'completed';
    t.revision = 3;
    t.result = result('已验收');
    f.store.saveTask(t);
    const before = f.store.taskRecord(t.id);
    f.manager.tasks.enqueueUser(s.id, '重试原任务', 'once');
    assert.deepEqual(f.store.taskRecord(t.id), before);
    assert.equal(f.store.taskJobs().length, 1);
    assert.equal(f.agent.inputs.length, 0);
  } finally {
    await f.cleanup();
  }
});

test('cancelled interactive tasks remain cancelled in the product catalog', async () => {
  const f = fixture();
  try {
    f.store.enableEmptyTaskModel();
    const s = f.store.create(incoming('').route, 'codex', f.dir);
    f.store.event(s.id, 'user', '有明确目标');
    const t = f.store.taskRecord(s.id)!;
    t.state = 'cancelled';
    f.store.saveTask(t);
    const node = f.manager.taskCatalog().find((n) => n.sessionId === s.id)!;
    assert.equal(node.goalState, 'cancelled');
    assert.equal(node.capabilities.canCreateChild, false);
  } finally {
    await f.cleanup();
  }
});

test('sending /tab task-resume in a child session resumes only itself and hides unrelated tasks', async () => {
  const f = fixture();
  f.agent.handler = async () => {};
  try {
    const t = await root(f);
    await until(() => f.store.taskRecord(t.id)?.state === 'waiting');
    const childA = await f.manager.tasks.createChild(t.sessionId!, {
      ...child('child-a'),
      title: '子任务 A',
      start: false,
    });
    const childB = await f.manager.tasks.createChild(t.sessionId!, {
      ...child('child-b'),
      title: '子任务 B',
      start: false,
    });
    const grandChild = await f.manager.tasks.createChild(childA.sessionId!, {
      ...child('grandchild-a'),
      title: '孙任务',
      start: false,
    });
    await f.manager.idle();
    for (const item of [childA, childB, grandChild]) {
      const rec = f.store.taskRecord(item.id)!;
      rec.state = 'blocked';
      f.store.saveTask(rec);
      const job = f.store.enqueueTask(item.id, `${item.id}:int`, 'interrupted work');
      job.state = 'interrupted';
      f.store.saveTaskJob(job);
    }
    const before = f.channel.sent.length;
    await f.manager.receive({
      ...incoming('/tab task-resume'),
      route: childA.route,
      replyTo: childA.route.thread,
    });
    await f.manager.idle();
    const reply = f.channel.sent.slice(before).at(-1)!.text;
    assert.ok(reply.includes('子任务 A'));
    assert.ok(reply.includes(childA.id));
    assert.ok(!reply.includes('子任务 B'));
    assert.ok(!reply.includes(childB.id));
    assert.ok(!reply.includes('孙任务'));
    assert.ok(!reply.includes(t.id));
    assert.notEqual(f.store.taskRecord(childA.id)?.state, 'blocked');
    assert.equal(f.store.taskRecord(childB.id)?.state, 'blocked');
    assert.equal(f.store.taskRecord(grandChild.id)?.state, 'blocked');

    // describe() and board() for a task show only itself and its descendants, never parent or siblings.
    const branchText = f.manager.tasks.describe(f.store.taskRecord(childA.id)!);
    assert.ok(branchText.includes('子任务 A'));
    assert.ok(branchText.includes('孙任务'));
    assert.ok(!branchText.includes('子任务 B'));
    assert.ok(!branchText.includes(t.id));
    const childBoard = f.manager.tasks.board(childA.sessionId!)!;
    assert.deepEqual(
      childBoard.tasks.map((item) => item.id),
      [childA.id, grandChild.id],
    );
  } finally {
    await f.cleanup();
  }
});

test('prioritize a queued user message only after interrupting the exact original turn; retain native id and order', async () => {
  const f = fixture();
  const gate = Promise.withResolvers<void>();
  f.agent.handler = async (run) => {
    if (f.agent.inputs.length === 1) {
      run.hooks.nativeId('same-worker');
      await new Promise<void>((resolve) =>
        run.signal.addEventListener('abort', () => resolve(), { once: true }),
      );
      await gate.promise;
      throw run.signal.reason;
    }
    run.hooks.text('ok');
  };
  try {
    const task = await root(f),
      sid = task.sessionId!;
    await until(() => f.agent.inputs.length === 1);
    for (const input of ['一', '二', '三']) f.manager.submit(sid, input);
    const queue = f.manager.tasks.userQueues()[task.id]!;
    assert.deepEqual(
      queue.items.map((x) => x.text),
      ['一', '二', '三'],
    );
    const selected = queue.items[1]!;
    assert.throws(() => f.manager.interruptAndContinue(sid, randomUUID(), selected.id), /已结束/);
    assert.throws(
      () => f.manager.interruptAndContinue(sid, queue.runningId!, randomUUID()),
      /出队/,
    );
    assert.equal(f.agent.inputs[0]!.signal.aborted, false);
    f.manager.interruptAndContinue(sid, queue.runningId!, selected.id);
    assert.throws(
      () =>
        f.manager.tasks.queueAction(sid, {
          action: 'cancel',
          jobId: selected.id,
          revision: selected.revision,
        }),
      /切换/,
    );
    assert.equal(f.agent.inputs[0]!.signal.aborted, true);
    assert.deepEqual(
      f.manager.tasks.userQueues()[task.id]!.items.map((x) => x.text),
      ['二', '一', '三'],
    );
    assert.throws(() => f.manager.interruptAndContinue(sid, queue.runningId!, selected.id), /切换/);
    assert.equal(f.manager.tasks.userQueues()[task.id]!.sendCount, 2);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(f.agent.inputs.length, 1);
    gate.resolve();
    await until(() => f.agent.inputs.length === 3);
    await f.manager.idle();
    assert.deepEqual(
      f.store
        .events(sid, 100)
        .filter((e) => e.type === 'user')
        .slice(1)
        .map((e) => e.text),
      ['二', '一\n\n三'],
    );
    assert.ok(
      f.agent.inputs
        .slice(1)
        .every((r) => r.session.id === sid && r.session.nativeId === 'same-worker'),
    );
    const first = f.store.taskJobs().find((j) => j.id === queue.runningId)!;
    assert.equal(first.state, 'interrupted');
    assert.equal(first.supersededBy, selected.id);
    assert.equal(f.store.taskRecord(task.id)?.state, 'waiting');
    assert.equal(f.manager.tasks.userQueues()[task.id], undefined);
  } finally {
    gate.resolve();
    await f.cleanup();
  }
});

test('pause during a queue switch wins over automatic continuation', async () => {
  const f = fixture();
  const gate = Promise.withResolvers<void>();
  f.agent.handler = async (run) => {
    await gate.promise;
    run.signal.throwIfAborted();
  };
  try {
    const task = await root(f),
      sid = task.sessionId!;
    await until(() => f.agent.inputs.length === 1);
    f.manager.submit(sid, 'new');
    const q = f.manager.tasks.userQueues()[task.id]!;
    f.manager.interruptAndContinue(sid, q.runningId!, q.items[0]!.id);
    f.manager.tasks.pause(task.id);
    gate.resolve();
    await f.manager.idle();
    assert.equal(f.store.taskRecord(task.id)?.state, 'paused');
    assert.equal(f.agent.inputs.length, 1);
    assert.equal(f.manager.tasks.userQueues()[task.id]?.items.length, 1);
  } finally {
    gate.resolve();
    await f.cleanup();
  }
});
