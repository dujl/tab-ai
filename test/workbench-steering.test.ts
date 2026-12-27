import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fixture, until } from './helpers.js';
import { createDashboard } from '../src/web/server.js';

async function setup(t: TestContext, steer?: (text: string) => Promise<boolean>) {
  const f = fixture();
  const gate = Promise.withResolvers<void>();
  const received: string[] = [];
  if (steer)
    Object.assign(f.agent, {
      steer: async (_session: unknown, text: string) => {
        received.push(text);
        return steer(text);
      },
    });
  f.agent.handler = async (run) => {
    run.hooks.nativeId('active-thread');
    run.hooks.inputAccepted?.({
      nativeId: 'active-thread',
      nativeTurnId: 'turn',
      evidence: 'fixture',
    });
    if (f.agent.inputs.length === 1) await gate.promise;
    run.hooks.text('ok');
  };
  const server = createDashboard(f.manager, 'local');
  t.after(async () => {
    gate.resolve();
    server.close();
    await f.cleanup();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  assert.ok(address && typeof address === 'object');
  const base = 'http://127.0.0.1:' + address.port + '/api';
  const headers = { authorization: 'Bearer local', 'content-type': 'application/json' };
  const task = await f.manager.createDashboardTask({
    key: 'test',
    title: '测试',
    objective: '开始',
    start: true,
  });
  const sid = task.sessionId!;
  await until(() => f.agent.inputs.length === 1);
  const state = async () => await (await fetch(base + '/state', { headers })).json();
  const runId = (await state()).steerableRuns[sid];
  const inputVersion = task.inputVersion;
  assert.ok(inputVersion);
  const post = (
    text: string,
    steerRunId?: string,
    key: string = randomUUID(),
    version = inputVersion,
  ) =>
    fetch(base + '/sessions/' + sid + '/messages', {
      method: 'POST',
      headers,
      body: JSON.stringify({ text, steerRunId, key, inputVersion: version }),
    });
  const queue = () => f.manager.tasks.userQueues()[task.taskId]!;
  return { ...f, received, gate, task, sid, runId, post, queue, state };
}

test('workbench appends to the active turn without consuming the editable, reorderable queue', async (t) => {
  const f = await setup(t, async () => true);
  assert.ok(f.runId);
  for (const msg of ['甲', '乙', '丙'])
    assert.equal((await (await f.post(msg)).json()).queued, true);
  const [a, b, c] = f.queue().items;
  f.manager.tasks.queueAction(f.sid, { action: 'edit', jobId: b!.id, revision: 0, text: '乙改' });
  f.manager.tasks.queueAction(f.sid, {
    action: 'move',
    jobId: b!.id,
    revision: 1,
    direction: 'up',
    neighborId: a!.id,
  });
  f.manager.tasks.queueAction(f.sid, { action: 'cancel', jobId: c!.id, revision: 0 });
  const key = randomUUID();
  for (let i = 0; i < 2; i++)
    assert.deepEqual(await (await f.post('追加一', f.runId, key)).json(), {
      ok: true,
      queued: false,
      steered: true,
    });
  assert.equal((await f.post('不同内容', f.runId, key)).status, 400);
  assert.equal((await f.post('追加二', f.runId)).ok, true);
  assert.deepEqual(f.received, ['追加一', '追加二']);
  assert.deepEqual(
    f.queue().items.map((item) => item.text),
    ['乙改', '甲'],
  );
  assert.equal(f.queue().sendCount, 1);
  assert.equal(f.agent.inputs.length, 1);
  assert.equal(f.agent.inputs[0]!.signal.aborted, false);
  assert.equal(
    f.manager.taskCatalog().find((n) => n.sessionId === f.sid)!.presentation?.runningJobs,
    1,
  );
  f.gate.resolve();
  await until(() => f.agent.inputs.length === 2);
  await f.manager.idle();
  assert.deepEqual(
    f.store
      .events(f.sid, 100)
      .filter((e) => e.type === 'user')
      .slice(1)
      .map((e) => e.text),
    ['追加一', '追加二', '乙改\n\n甲'],
  );
  assert.equal(f.store.taskJobs('running').length, 0);
  assert.equal(f.store.taskRecord(f.task.taskId)?.autoTurns, 2);
  assert.equal((await f.state()).steerableRuns[f.sid], undefined);
});

test('unsupported adapters and expired turn IDs fall back to queue without injecting into another turn', async (t) => {
  const f = await setup(t);
  assert.equal(f.runId, undefined);
  assert.equal((await (await f.post('排队', randomUUID())).json()).queued, true);
  assert.deepEqual(
    f.queue().items.map((j) => j.text),
    ['排队'],
  );
});

test('only explicit non-delivery may enqueue and versions are checked before steering', async (t) => {
  const f = await setup(t, async () => false);
  assert.ok(f.runId);
  assert.equal((await f.post('过期', f.runId, randomUUID(), 'old')).status, 400);
  assert.equal((await (await f.post('轮次已变', randomUUID())).json()).queued, true);
  const key = randomUUID();
  assert.equal((await (await f.post('未送达', f.runId, key)).json()).queued, true);
  assert.equal((await f.post('未送达', f.runId, key)).ok, true);
  assert.deepEqual(f.received, ['未送达']);
  assert.deepEqual(
    f.queue().items.map((j) => j.text),
    ['轮次已变', '未送达'],
  );
});

test('an in-flight or uncertain steering receipt blocks retries through either route', async (t) => {
  const ack = Promise.withResolvers<boolean>();
  const f = await setup(t, () => ack.promise);
  const key = randomUUID();
  const first = f.post('可能已送达', f.runId, key);
  await until(() => f.received.length === 1);
  assert.equal((await f.post('可能已送达', undefined, key)).status, 409);
  ack.reject(Error('disconnected'));
  assert.equal((await first).status, 409);
  assert.equal((await (await f.post('可能已送达', f.runId, key)).json()).unconfirmedSteer, true);
  assert.deepEqual(f.received, ['可能已送达']);
  assert.equal(f.queue(), undefined);
  assert.equal(f.agent.inputs.length, 1);
});
