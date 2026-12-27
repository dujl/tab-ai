import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, until } from './helpers.js';

const start = (key: string) => ({ key, title: key, objective: key, start: true });

test('queued children follow the current parent turn and earlier children, parallel review can start alongside them', async () => {
  const f = fixture();
  f.config.maxConcurrentRuns = 6;
  const gates = new Map(
    ['parent', 'edit', 'review', 'next', 'last'].map((title) => [
      title,
      Promise.withResolvers<void>(),
    ]),
  );
  const started: string[] = [];
  f.agent.handler = async (run) => {
    const title = f.manager.tasks.forSession(run.session.id)!.title;
    started.push(title);
    await gates.get(title)?.promise;
    run.hooks.text('ok');
  };
  try {
    const parent = await f.manager.createDashboardTask(start('parent'));
    const child = (key: string, startMode: 'parallel' | 'queued') =>
      f.manager.createDashboardTask({ ...start(key), startMode }, parent.key);
    await until(() => started.includes('parent'));
    const edit = await child('edit', 'parallel');
    await until(() => started.includes('edit'));
    const next = await child('next', 'queued');
    const last = await child('last', 'queued');
    assert.equal(f.store.taskRecord(next.taskId!)!.startAfterJobs?.length, 2);
    assert.equal(f.store.taskRecord(last.taskId!)!.startAfterJobs?.length, 3);
    await child('review', 'parallel');
    await until(() => started.includes('review'));
    assert.deepEqual(started, ['parent', 'edit', 'review']);
    assert.ok(f.agent.inputs.every((r) => !r.signal.aborted));
    gates.get('edit')!.resolve();
    await until(() => f.store.taskRecord(edit.taskId!)?.state === 'waiting');
    assert.ok(!started.includes('next'));
    gates.get('parent')!.resolve();
    await until(() => started.includes('next'));
    assert.ok(!started.includes('last'));
    assert.equal(f.store.taskRecord(next.taskId!)?.startAfterJobs, undefined);
    gates.get('next')!.resolve();
    await until(() => started.includes('last'));
    assert.deepEqual(started, ['parent', 'edit', 'review', 'next', 'last']);
    assert.equal(f.agent.inputs[2]!.signal.aborted, false);
    assert.equal(f.store.taskJobs('interrupted').length, 0);
  } finally {
    for (const gate of gates.values()) gate.resolve();
    await f.cleanup();
  }
});

test('queued starts ignore unrelated work and drafts, survive duplicate requests and release on cancellation', async () => {
  const f = fixture();
  const gate = Promise.withResolvers<void>();
  f.agent.handler = async (run) => {
    if (f.manager.tasks.forSession(run.session.id)?.title === 'unrelated') await gate.promise;
    run.hooks.text('ok');
  };
  try {
    await f.manager.createDashboardTask(start('unrelated'));
    await until(() => f.agent.inputs.length === 1);
    const parent = await f.manager.createDashboardTask({ key: 'main', title: 'main' });
    await f.manager.createDashboardTask({ key: 'draft', title: 'draft' }, parent.key);
    f.config.maxConcurrentRuns = 1;
    const first = await f.manager.createDashboardTask(
      { ...start('first'), startMode: 'queued' },
      parent.key,
    );
    assert.equal(f.store.taskRecord(first.taskId!)?.startAfterJobs, undefined);
    const input = { ...start('second'), startMode: 'queued' };
    const second = await f.manager.createDashboardTask(input, parent.key);
    assert.equal((await f.manager.createDashboardTask(input, parent.key)).taskId, second.taskId);
    assert.equal(f.store.taskRecord(second.taskId!)?.startAfterJobs?.length, 1);
    f.manager.submit(second.sessionId!, 'extra');
    f.manager.tasks.cancel(first.taskId!);
    f.config.maxConcurrentRuns = 3;
    f.manager.tasks.refreshAndSchedule(f.store.taskRecord(second.taskId!)!);
    await until(() => f.agent.inputs.length === 2);
    assert.equal(f.agent.inputs[1]!.session.id, second.sessionId);
    assert.match(f.agent.inputs[1]!.text, /任务：second[\s\S]*\n\nextra/);
    assert.equal(f.store.taskJobs('pending').length, 0);
  } finally {
    gate.resolve();
    await f.cleanup();
  }
});

test('child start mode is validated and cannot silently turn a draft into active work', async () => {
  const f = fixture();
  try {
    const parent = await f.manager.createDashboardTask({ key: 'main', title: 'main' });
    await assert.rejects(
      f.manager.createDashboardTask({ ...start('root'), startMode: 'queued' }),
      /子任务/,
    );
    await assert.rejects(
      f.manager.createDashboardTask(
        { ...start('child'), startMode: 'queued', start: false },
        parent.key,
      ),
      /子任务/,
    );
    await assert.rejects(
      f.manager.createDashboardTask({ ...start('invalid'), startMode: 'unknown' }, parent.key),
    );
    assert.equal(f.store.taskRecords().length, 1);
    assert.equal(f.store.taskJobs().length, 0);
  } finally {
    await f.cleanup();
  }
});

test('quick and configured child launches preserve explicit choices on modern and older dashboards', async () => {
  const { childLaunch } = await import('../src/web/public/workbench.js');
  assert.deepEqual(childLaunch('parallel', true), { start: true, startMode: 'parallel' });
  assert.deepEqual(childLaunch('queued', true), { start: true, startMode: 'queued' });
  assert.deepEqual(childLaunch('defer', true), { start: false });
  assert.deepEqual(childLaunch('parallel', false), { start: true });
  assert.throws(() => childLaunch('queued', false), /不支持/);
});
