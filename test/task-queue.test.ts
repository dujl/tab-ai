import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, until } from './helpers.js';
import { createDashboard } from '../src/web/server.js';
import { messageBatches } from '../src/core/task-queue.js';
import type { TaskJob } from '../src/core/task-model.js';

test('message batches respect task order, internal jobs, entry permissions and UTF-8 limits', () => {
  const job = (id: string, options: Partial<TaskJob> = {}): TaskJob => ({
    id,
    taskId: 't',
    key: 't:user:' + id,
    at: 0,
    state: 'pending',
    text: id,
    ...options,
  });
  const entry = { id: 'inbox', version: 1, sender: 'one' };
  const pending = [
    job('a'),
    job('other', { taskId: 's', key: 's:user:other' }),
    job('b'),
    job('internal', { key: 't:report' }),
    job('c'),
    job('d', { entry }),
    job('e', { entry: { ...entry } }),
    job('f', { entry: { ...entry, sender: 'two' } }),
    job('g', { entry: { ...entry, once: true } }),
    job('h', { entry: { ...entry, once: true } }),
    job('i', { text: '字'.repeat(85332) }),
    job('j', { text: '12' }),
    job('k'),
    job('l', { text: '字'.repeat(85333) }),
    job('m'),
  ];
  assert.deepEqual(
    Array.from(messageBatches(pending).values(), (batch) => batch.map((j) => j.id)),
    [
      ['a', 'b'],
      ['other'],
      ['c'],
      ['d', 'e'],
      ['f'],
      ['g'],
      ['h'],
      ['i', 'j'],
      ['k'],
      ['l'],
      ['m'],
    ],
  );
});

test('queued user launches expose only the objective and rebuild the prompt on edit', async () => {
  const f = fixture();
  f.config.maxConcurrentRuns = 0;
  f.agent.handler = async (run) => run.hooks.text('ok');
  try {
    const long = '初始要求'.repeat(600);
    const root = await f.manager.createDashboardTask({
      key: 'root',
      title: '排队测试',
      objective: long,
      criteria: '保留验收条件',
      start: true,
    });
    const tasks = f.manager.tasks;
    const sid = root.sessionId!;
    const queued = () => tasks.userQueues()[root.taskId!]!.items;
    const [item] = queued();
    assert.equal(item!.initial, true);
    assert.equal(item!.truncated, true);
    assert.equal(item!.text, long.slice(0, 2000) + '…');
    const target = { jobId: item!.id, revision: item!.revision };
    assert.deepEqual(tasks.queueAction(sid, { ...target, action: 'read' }), { text: long });
    assert.equal(
      f.manager.taskCatalog().find((n) => n.key === root.key)?.presentation?.queuedMessages,
      1,
    );
    tasks.queueAction(sid, { ...target, action: 'edit', text: '修改后的目标' });
    assert.equal(queued()[0]!.text, '修改后的目标');
    assert.equal(f.store.taskRecord(root.taskId!)!.objective, '修改后的目标');
    assert.throws(() => tasks.queueAction(sid, { ...target, action: 'cancel' }), /已被修改/);
    f.config.maxConcurrentRuns = 1;
    tasks.kick();
    await until(() => f.agent.inputs.length === 1);
    assert.match(f.agent.inputs[0]!.text, /目标：修改后的目标\n验收条件：保留验收条件/);
    assert.doesNotMatch(f.agent.inputs[0]!.text, /初始要求/);
    assert.throws(
      () => tasks.queueAction(sid, { ...target, action: 'cancel', revision: 1 }),
      /不在队列/,
    );
  } finally {
    await f.cleanup();
  }
});

test('withdrawing a queued child launch leaves a draft or promotes its first supplement', async () => {
  const f = fixture();
  f.config.maxConcurrentRuns = 0;
  f.agent.handler = async (run) => run.hooks.text('ok');
  try {
    const tasks = f.manager.tasks;
    const parent = await f.manager.createDashboardTask({ key: 'root', title: '主任务' });
    const child = (key: string) =>
      f.manager.createDashboardTask(
        { key, title: key, objective: '待撤回', start: true, startMode: 'queued' },
        parent.key,
      );
    const first = await child('first');
    const second = await child('second');
    const queued = (id: string) => tasks.userQueues()[id]?.items ?? [];
    const [launch] = queued(second.taskId!);
    assert.equal(f.store.taskRecord(second.taskId!)!.startAfterJobs?.length, 1);
    tasks.queueAction(second.sessionId!, { action: 'cancel', jobId: launch!.id, revision: 0 });
    const draft = f.store.taskRecord(second.taskId!)!;
    assert.equal(draft.state, 'waiting');
    assert.equal(draft.deferred, true);
    assert.equal(draft.startAfterJobs, undefined);
    assert.equal(draft.objective, '');
    assert.deepEqual(queued(second.taskId!), []);
    const sid = first.sessionId!;
    f.manager.submit(sid, '保留的要求');
    const [goal, extra] = queued(first.taskId!);
    assert.throws(
      () =>
        tasks.queueAction(sid, {
          action: 'move',
          jobId: extra!.id,
          revision: 0,
          direction: 'up',
          neighborId: goal!.id,
        }),
      /任务目标/,
    );
    tasks.queueAction(sid, { action: 'cancel', jobId: goal!.id, revision: 0 });
    assert.equal(queued(first.taskId!)[0]!.revision, 1);
    assert.equal(f.store.taskRecord(first.taskId!)!.objective, '保留的要求');
    f.config.maxConcurrentRuns = 2;
    tasks.kick();
    await until(() => f.agent.inputs.length > 0);
    await f.manager.idle();
    assert.equal(f.agent.inputs.length, 1);
    assert.match(f.agent.inputs[0]!.text, /任务：first\n目标：保留的要求/);
    assert.doesNotMatch(f.agent.inputs[0]!.text, /待撤回/);
  } finally {
    await f.cleanup();
  }
});

test('an agent-created initial job stays outside the user message queue', async () => {
  const f = fixture();
  f.config.maxConcurrentRuns = 0;
  try {
    const parent = await f.manager.createDashboardTask({ key: 'root', title: '主任务' });
    const tasks = f.manager.tasks;
    const child = await tasks.createChild(parent.sessionId!, {
      key: 'agent-child',
      title: '自动任务',
      objective: '内部任务目标',
      criteria: '检查',
    });
    const job = f.store.taskJobs('pending').find((j) => j.taskId === child.id)!;
    assert.equal(tasks.userQueues()[child.id], undefined);
    assert.throws(
      () => tasks.queueAction(child.sessionId!, { action: 'cancel', jobId: job.id, revision: 0 }),
      /不在队列/,
    );
  } finally {
    await f.cleanup();
  }
});

test('edit, move and withdraw affect dispatch without interrupting the current turn', async () => {
  const f = fixture();
  const gate = Promise.withResolvers<void>();
  f.agent.handler = async (run) => {
    if (f.agent.inputs.length === 1) {
      run.hooks.nativeId('queue-test');
      await gate.promise;
    }
    run.hooks.text('ok');
  };
  try {
    const task = await f.manager.createDashboardTask({
      key: 'queue',
      title: '任务',
      objective: '开始',
      start: true,
    });
    const sid = task.sessionId!;
    await until(() => f.agent.inputs.length === 1);
    for (const text of ['甲', '乙', '丙']) f.manager.submit(sid, text);
    const tasks = f.manager.tasks;
    const current = () => tasks.userQueues()[task.taskId]!;
    const { runningId, items } = current();
    const [a, b, c] = items;
    const target = { jobId: b!.id, revision: b!.revision };
    assert.throws(
      () => tasks.queueAction(sid, { action: 'cancel', jobId: runningId!, revision: 0 }),
      /不在队列/,
    );
    for (const text of ['  ', '字'.repeat(86000)])
      assert.throws(() => tasks.queueAction(sid, { ...target, action: 'edit', text }), /非空/);
    tasks.queueAction(sid, { ...target, action: 'edit', text: '修改后' });
    assert.throws(() => tasks.queueAction(sid, { ...target, action: 'cancel' }), /修改/);
    assert.throws(() => f.manager.interruptAndContinue(sid, runningId!, b!.id, 0), /修改/);
    assert.throws(
      () =>
        tasks.queueAction(sid, {
          ...target,
          revision: 1,
          action: 'move',
          direction: 'up',
          neighborId: c!.id,
        }),
      /相邻/,
    );
    tasks.queueAction(sid, {
      ...target,
      revision: 1,
      action: 'move',
      direction: 'up',
      neighborId: a!.id,
    });
    assert.equal(current().items[0]!.at, b!.at);
    const cancel = { action: 'cancel' as const, jobId: c!.id, revision: 0 };
    tasks.queueAction(sid, cancel);
    assert.throws(() => tasks.queueAction(sid, cancel), /不在队列/);
    f.manager.submit(sid, '丁');
    const expected = ['修改后', '甲', '丁'];
    assert.deepEqual(
      current().items.map((i) => i.text),
      expected,
    );
    assert.equal(current().sendCount, 1);
    assert.equal(f.agent.inputs[0]!.signal.aborted, false);
    gate.resolve();
    await until(() => f.agent.inputs.length === 2);
    await f.manager.idle();
    assert.equal(f.agent.inputs.length, 2);
    assert.equal(f.agent.inputs[1]!.session.nativeId, 'queue-test');
    assert.ok(f.agent.inputs[1]!.text.startsWith(expected.join('\n\n')));
    assert.equal(
      f.store.events(sid, 100).findLast((e) => e.type === 'user')?.text,
      expected.join('\n\n'),
    );
    assert.equal(f.store.taskRecord(task.taskId)?.autoTurns, 2);
    const merged = f.store.taskJobs().filter((j) => j.mergedInto === b!.id);
    assert.deepEqual(
      merged.map((j) => j.text),
      ['甲', '丁'],
    );
    assert.ok(merged.every((j) => j.state === 'done' && j.outcome === 'completed'));
    assert.throws(
      () => tasks.queueAction(sid, { ...target, revision: 2, action: 'edit', text: '迟到' }),
      /不在队列/,
    );
    assert.equal(tasks.userQueues()[task.taskId], undefined);
  } finally {
    gate.resolve();
    await f.cleanup();
  }
});

test('interrupting a reordered batch targets one turn and consumes every included message', async () => {
  const f = fixture();
  f.config.maxConcurrentRuns = 0;
  const gate = Promise.withResolvers<void>();
  f.agent.handler = async (run) => {
    if (f.agent.inputs.length === 1) await gate.promise;
    run.signal.throwIfAborted();
    run.hooks.text('ok');
  };
  try {
    const task = await f.manager.createDashboardTask({ key: 'batch', title: '批量' });
    const sid = task.sessionId!;
    const queues = () => f.manager.tasks.userQueues()[task.taskId]!;
    for (const input of ['一', '二']) f.manager.submit(sid, input);
    const [a, b] = queues().items;
    f.manager.tasks.queueAction(sid, {
      action: 'move',
      jobId: b!.id,
      revision: 0,
      direction: 'up',
      neighborId: a!.id,
    });
    f.config.maxConcurrentRuns = 1;
    f.manager.tasks.kick();
    await until(() => f.agent.inputs.length === 1);
    assert.match(f.agent.inputs[0]!.text, /用户本次要求：\n二\n\n一/);
    assert.equal(
      f.manager.taskCatalog().find((t) => t.key === task.key)?.presentation?.runningJobs,
      1,
    );
    f.manager.submit(sid, '三');
    const next = queues();
    assert.equal(next.runningId, b!.id);
    assert.deepEqual(
      next.items.map((j) => j.text),
      ['三'],
    );
    const selected = next.items[0]!;
    f.manager.interruptAndContinue(sid, next.runningId!, selected.id);
    gate.resolve();
    await until(() => f.agent.inputs.length === 2);
    await f.manager.idle();
    assert.match(f.agent.inputs[1]!.text, /^三/);
    const interrupted = f.store.taskJobs('interrupted');
    assert.equal(interrupted.length, 2);
    assert.ok(
      interrupted.every((j) => j.supersededBy === selected.id && j.outcome === 'interrupted'),
    );
    assert.equal(f.store.taskJobs('running').length, 0);
    assert.equal(queues(), undefined);
  } finally {
    gate.resolve();
    await f.cleanup();
  }
});

test('launch instructions and inferred objective follow the first remaining deferred message', async () => {
  const f = fixture();
  f.config.maxConcurrentRuns = 0;
  try {
    const task = await f.manager.createDashboardTask({ key: 'defer', title: '准备' });
    const sid = task.sessionId!;
    const queued = () => f.store.scheduledTaskJobs().filter((j) => j.taskId === task.taskId);
    const record = () => f.store.taskRecord(task.taskId)!;
    const change = f.manager.tasks.queueAction.bind(f.manager.tasks, sid);
    f.manager.submit(sid, '初稿');
    const first = queued()[0]!;
    change({ jobId: first.id, revision: 0, action: 'edit', text: '目标一' });
    assert.equal(record().objective, '目标一');
    assert.doesNotMatch(queued()[0]!.text, /初稿/);
    f.manager.submit(sid, '目标二');
    const second = queued()[1]!;
    change({
      jobId: first.id,
      revision: 1,
      action: 'move',
      direction: 'down',
      neighborId: second.id,
    });
    assert.equal(record().objective, '目标二');
    assert.match(queued()[0]!.text, /目标：目标二[\s\S]+用户本次要求：\n目标二$/);
    assert.equal(queued()[1]!.text, '目标一');
    change({ jobId: second.id, revision: 1, action: 'cancel' });
    assert.match(queued()[0]!.text, /目标：目标一[\s\S]+用户本次要求：\n目标一$/);
    change({ jobId: first.id, revision: queued()[0]!.queueRevision!, action: 'cancel' });
    assert.equal(record().objective, '');
    assert.equal(record().deferred, true);
    assert.equal(queued().length, 0);
    f.manager.submit(sid, '新目标');
    assert.match(queued()[0]!.text, /目标：新目标/);
  } finally {
    await f.cleanup();
  }
});

test('web queue reads full text on demand and protects other sessions and internal jobs', async () => {
  const f = fixture();
  f.config.maxConcurrentRuns = 0;
  const server = createDashboard(f.manager, 'local');
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    const post = (sid: string, data: unknown) =>
      fetch('http://127.0.0.1:' + address.port + '/api/sessions/' + sid + '/queue', {
        method: 'POST',
        headers: { authorization: 'Bearer local', 'content-type': 'application/json' },
        body: JSON.stringify(data),
      });
    const task = await f.manager.createDashboardTask({
      key: 'q1',
      title: '队列',
      objective: '保留',
    });
    const other = await f.manager.createDashboardTask({ key: 'q2', title: '其他' });
    const sid = task.sessionId!;
    const text = '长消息'.repeat(1100) + '尾部';
    f.manager.submit(sid, text);
    const internal = f.store.enqueueTask(task.taskId, task.taskId + ':internal', '内部');
    f.manager.submit(other.sessionId!, '其他消息');
    f.manager.submit(sid, '第二条');
    const [first, second] = f.manager.tasks.userQueues()[task.taskId]!.items;
    assert.equal(first!.truncated, true);
    assert.equal(first!.text.length, 2001);
    const target = { jobId: first!.id, revision: 0 };
    assert.deepEqual(await (await post(sid, { ...target, action: 'read' })).json(), { text });
    assert.equal((await post(other.sessionId!, { ...target, action: 'cancel' })).ok, false);
    assert.equal(
      (await post(sid, { action: 'cancel', jobId: internal.id, revision: 0 })).ok,
      false,
    );
    assert.equal((await post(sid, { action: 'cancel', jobId: first!.id })).ok, false);
    assert.equal((await post(sid, { ...target, action: 'edit', text: text + '改' })).status, 200);
    assert.equal(
      (
        await post(sid, {
          ...target,
          action: 'move',
          direction: 'down',
          revision: 1,
          neighborId: second!.id,
        })
      ).status,
      200,
    );
    const scheduled = f.store.scheduledTaskJobs();
    assert.deepEqual(
      scheduled.map((j) => j.userText ?? j.text),
      ['第二条', '内部', '其他消息', text + '改'],
    );
    assert.equal(f.store.taskRecord(task.taskId)?.objective, '保留');
    f.store.saveTaskJob({ ...scheduled[0]!, state: 'running' });
    assert.deepEqual(
      f.store.scheduledTaskJobs().map((j) => j.id),
      scheduled.slice(1).map((j) => j.id),
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
    await f.cleanup();
  }
});

test('the first surviving follow-up carries the reopened delivery context', async () => {
  const f = fixture();
  f.agent.handler = async (run) => {
    f.manager.tasks.report(run.session.id, {
      summary: '完成',
      artifacts: [],
      checks: ['通过'],
      issues: [],
    });
    run.hooks.text('ok');
  };
  try {
    const t = await f.manager.createDashboardTask({
      key: 'done',
      title: '已交付',
      objective: '工作',
      start: true,
    });
    const sid = t.sessionId!;
    await until(() => f.store.taskRecord(t.taskId)?.state === 'completed');
    await f.manager.idle();
    f.config.maxConcurrentRuns = 0;
    for (const text of ['第一条', '第二条']) f.manager.submit(sid, text);
    const queue = () => f.manager.tasks.userQueues()[t.taskId]!.items;
    const [first, second] = queue();
    f.manager.tasks.queueAction(sid, {
      action: 'move',
      direction: 'up',
      jobId: second!.id,
      revision: 0,
      neighborId: first!.id,
    });
    assert.deepEqual(
      f.store.scheduledTaskJobs().map((j) => !!j.followUp),
      [true, false],
    );
    f.manager.tasks.queueAction(sid, {
      action: 'cancel',
      jobId: second!.id,
      revision: queue()[0]!.revision,
    });
    assert.equal(f.store.scheduledTaskJobs()[0]!.followUp, true);
    f.manager.tasks.queueAction(sid, {
      action: 'cancel',
      jobId: first!.id,
      revision: queue()[0]!.revision,
    });
    assert.equal(f.store.taskRecord(t.taskId)?.state, 'waiting');
    assert.equal(f.manager.tasks.userQueues()[t.taskId], undefined);
  } finally {
    await f.cleanup();
  }
});
