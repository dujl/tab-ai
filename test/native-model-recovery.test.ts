import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, incoming } from './helpers.js';
import { CodexAdapter } from '../src/agents/codex.js';
async function setup() {
  const f = fixture();
  const exe = join(f.dir, 'native-fixture.mjs');
  copyFileSync(new URL('./fixtures/fake-model-recovery.mjs', import.meta.url), exe);
  chmodSync(exe, 0o755);
  const adapter = new CodexAdapter(exe);
  const session = f.store.create(incoming('').route, 'codex', f.dir);
  session.taskId = 'child-task';
  const hooks = {
    nativeId(id: string) {
      session.nativeId = id;
    },
    activity() {},
    text() {},
    async ask() {
      throw Error('unexpected approval');
    },
  };
  const trace = () =>
    readFileSync(join(f.dir, 'trace.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((x) => JSON.parse(x));
  return { ...f, adapter, session, hooks, trace };
}
test('an invalid inherited Codex model is replaced locally before any business turn', async () => {
  const f = await setup();
  try {
    await f.adapter.run({
      session: f.session,
      text: 'implement',
      signal: AbortSignal.timeout(5000),
      hooks: f.hooks,
    });
    const requests = f.trace();
    assert.equal(requests.find((x) => x.method === 'thread/start')?.params.model, 'good-model');
    assert.equal(requests.find((x) => x.method === 'turn/start')?.params.model, 'good-model');
    assert.equal(f.session.settings?.effort, 'medium');
    assert.equal(f.session.modelFallback?.from, 'bad-model');
    assert.equal(f.session.nativeId, 'native-child');
    assert.equal(requests.filter((x) => x.method === 'turn/start').length, 1);
  } finally {
    await f.adapter.close();
    await f.cleanup();
  }
});
test('an explicitly selected inaccessible model is rejected before a native thread starts', async () => {
  const f = await setup();
  try {
    f.session.settings = { model: 'bad-model' };
    await assert.rejects(
      f.adapter.run({
        session: f.session,
        text: 'implement',
        signal: AbortSignal.timeout(5000),
        hooks: f.hooks,
      }),
      /模型|model/,
    );
    assert.ok(!f.trace().some((x) => x.method === 'thread/start' || x.method === 'turn/start'));
    assert.equal(f.session.settings.model, 'bad-model');
  } finally {
    await f.adapter.close();
    await f.cleanup();
  }
});
test('a missing default never silently chooses another provider or starts work', async () => {
  const f = await setup();
  try {
    writeFileSync(join(f.dir, 'no-default'), '');
    await assert.rejects(
      f.adapter.run({
        session: f.session,
        text: 'implement',
        signal: AbortSignal.timeout(5000),
        hooks: f.hooks,
      }),
      /模型|model/,
    );
    assert.ok(!f.trace().some((x) => x.method === 'turn/start'));
    assert.equal(f.session.settings, undefined);
  } finally {
    await f.adapter.close();
    await f.cleanup();
  }
});

test('an inherited model ID from another provider is never accepted as the current provider model', async () => {
  const f = await setup();
  const { TraecliAdapter } = await import('../src/agents/traecli.js');
  const adapter = new TraecliAdapter(join(f.dir, 'native-fixture.mjs'));
  try {
    writeFileSync(join(f.dir, 'cross-provider'), '');
    f.session.agent = 'traecli';
    await assert.rejects(
      adapter.run({
        session: f.session,
        text: 'implement',
        signal: AbortSignal.timeout(5000),
        hooks: f.hooks,
      }),
      /模型|model/,
    );
    assert.ok(!f.trace().some((r) => r.method === 'thread/start' || r.method === 'turn/start'));
  } finally {
    await adapter.close();
    await f.adapter.close();
    await f.cleanup();
  }
});

test('model fallback audit records the actual sent model and the failed native turn', async (t) => {
  const f = await setup();
  const updates = t.mock.method(f.store, 'updateEvent');
  try {
    (f.manager as unknown as { agents: Record<string, unknown> }).agents.codex = f.adapter;
    writeFileSync(join(f.dir, 'runtime-error'), '');
    const source = f.store.create(incoming('').route, 'codex', f.dir);
    const task = await f.manager.createTask({
      sourceSessionId: source.id,
      key: 'native-audit',
      title: 'audit',
      objective: 'verify model receipt',
      workspace: f.dir,
      agent: 'codex',
    });
    const { until } = await import('./helpers.js');
    await until(() => f.store.taskRecord(task.id)?.state === 'blocked');
    await f.manager.idle();
    const inputs = f.store.events(task.sessionId!).filter((e) => e.type === 'agent_input');
    assert.equal(inputs.length, 1);
    const sending = updates.mock.calls
      .filter(({ arguments: [id] }) => id === inputs[0]!.id)
      .map(({ arguments: [, text] }) => JSON.parse(text))
      .find((e) => e.status === 'sending');
    assert.equal(sending.model, 'good-model');
    const submitted = JSON.parse(inputs[0]!.text);
    assert.equal(submitted.status, 'submitted');
    assert.equal(submitted.model, sending.model);
    assert.equal(submitted.receipt.nativeTurnId, 'native-turn');
    assert.equal(f.store.taskRecord(task.id)?.failure?.nativeTurnId, 'native-turn');
  } finally {
    await f.adapter.close();
    await f.cleanup();
  }
});

test('an existing dynamic-tool native session refreshes task controls without resetting its history', async () => {
  const f = await setup();
  let bridge:
    Awaited<ReturnType<typeof import('../src/core/task-bridge.js').taskBridge>> | undefined;
  try {
    f.agent.handler = async () => {};
    const source = f.store.create(incoming('').route, 'codex', f.dir);
    const task = await f.manager.createTask({
      sourceSessionId: source.id,
      key: 'tools-refresh',
      title: 'refresh',
      objective: 'refresh controls',
      workspace: f.dir,
      agent: 'codex',
    });
    const { until } = await import('./helpers.js');
    await until(() => f.store.taskRecord(task.id)?.state === 'waiting');
    const session = f.store.get(task.sessionId!)!;
    session.nativeId = 'native-child';
    session.codexTaskTools = 'dynamic';
    f.store.save(session);
    const { taskBridge } = await import('../src/core/task-bridge.js');
    bridge = await taskBridge(f.manager.tasks, session.id, new AbortController().signal);
    await f.adapter.run({
      session,
      text: 'continue',
      taskBridge: bridge,
      signal: AbortSignal.timeout(5000),
      hooks: f.hooks,
    });
    const trace = f.trace();
    const resumed = trace.find((r) => r.method === 'thread/resume');
    assert.equal(resumed.params.threadId, 'native-child');
    const servers = Object.values(resumed.params.config) as { url: string; enabled: boolean }[];
    assert.equal(servers[0]?.url, bridge.url);
    assert.equal(servers[0]?.enabled, true);
    assert.ok(!trace.some((r) => r.method === 'thread/start'));
    assert.equal(session.codexTaskTools, 'mcp');
    assert.ok(session.taskToolsSchema);
  } finally {
    await bridge?.close();
    await f.adapter.close();
    await f.cleanup();
  }
});

test('TRAE clears inherited variant before resume and classifies rejection before turn dispatch', async () => {
  const f = await setup();
  const { TraecliAdapter } = await import('../src/agents/traecli.js');
  const { taskFailure } = await import('../src/core/task-failure.js');
  const adapter = new TraecliAdapter(join(f.dir, 'native-fixture.mjs'));
  try {
    f.session.agent = 'traecli';
    f.session.settings = { model: 'good-model' };
    f.session.nativeId = 'native-child';
    writeFileSync(join(f.dir, 'variant-rejected'), '');
    await assert.rejects(
      adapter.run({
        session: f.session,
        text: 'continue',
        signal: AbortSignal.timeout(5000),
        hooks: f.hooks,
      }),
      (error) => {
        const failure = taskFailure(f.session, error);
        assert.equal(failure.kind, 'model');
        assert.equal(failure.phase, 'preflight');
        assert.equal(failure.effects, 'none');
        assert.equal(taskFailure(f.session, error, true).effects, 'unknown');
        return true;
      },
    );
    const trace = f.trace();
    assert.deepEqual(trace.find((r) => r.method === 'thread/resume')?.params.config, {
      model_backend_variant: '',
      model_reasoning_effort: 'none',
    });
    assert.equal(
      trace.some((r) => r.method === 'turn/start'),
      false,
    );
  } finally {
    await adapter.close();
    await f.adapter.close();
    await f.cleanup();
  }
});
