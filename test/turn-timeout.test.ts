import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { loadConfig } from '../src/config.js';
import { fixture, incoming, until } from './helpers.js';

test('defaults allow long active turns and explicit total limits remain unchanged', async () => {
  const f = fixture();
  try {
    const path = join(f.dir, 'config.json');
    const raw = { workspaces: { default: f.dir } };
    writeFileSync(path, JSON.stringify(raw));
    assert.equal(loadConfig(path).turnTimeoutMs, 4 * 60 * 60 * 1000);
    assert.equal(loadConfig(path).turnIdleTimeoutMs, 30 * 60 * 1000);
    writeFileSync(
      path,
      JSON.stringify({ ...raw, turnTimeoutMs: 1800000, turnIdleTimeoutMs: 60000 }),
    );
    assert.equal(loadConfig(path).turnTimeoutMs, 1800000);
    assert.equal(loadConfig(path).turnIdleTimeoutMs, 60000);
    for (const key of ['turnTimeoutMs', 'turnIdleTimeoutMs']) {
      writeFileSync(path, JSON.stringify({ ...raw, [key]: 0 }));
      assert.throws(() => loadConfig(path));
    }
  } finally {
    await f.cleanup();
  }
});

test('manager keeps active native work alive beyond the idle window', async (t) => {
  const f = fixture();
  // Model regular native progress independently of the CI runner's scheduling latency.
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  f.config.turnIdleTimeoutMs = 400;
  f.agent.handler = async (run) => {
    run.hooks.nativeId('same-native');
    for (let i = 0; i < 10; i++) {
      t.mock.timers.tick(100);
      run.signal.throwIfAborted();
      if (i % 5 === 0) run.hooks.activity?.('Native progress');
      if (i % 5 === 1) run.hooks.tool?.({ id: 'test-tool', name: 'tests', status: 'running' });
      if (i % 5 === 2) run.hooks.usage?.({ source: 'codex', contextTokens: i + 1 });
      if (i % 5 === 3) run.hooks.text('Progress saved');
      if (i % 5 === 4) run.hooks.outputActivity?.();
      await new Promise<void>((resolve) => setImmediate(resolve));
    }
  };
  try {
    await f.manager.receive(incoming('work'));
    await f.manager.idle();
    const session = f.store.list()[0]!;
    assert.equal(session.status, 'idle');
    assert.equal(session.nativeId, 'same-native');
    assert.equal(f.agent.inputs.length, 1);
    assert.ok(!f.store.events(session.id).some((e) => e.type === 'turn_timeout'));
  } finally {
    await f.cleanup();
  }
});

for (const kind of ['idle', 'total'] as const) {
  test(`manager audits ${kind} timeout, preserves context and never replays aborted work`, async () => {
    const f = fixture();
    f.config.turnIdleTimeoutMs = kind === 'idle' ? 200 : 5000;
    f.config.turnTimeoutMs = kind === 'total' ? 200 : 5000;
    f.agent.handler = async (run) => {
      run.hooks.nativeId('keep-native');
      run.hooks.text('Saved partial result');
      // Some native backends resolve after cancellation rather than throwing.
      await new Promise<void>((resolve) =>
        run.signal.addEventListener('abort', () => resolve(), { once: true }),
      );
    };
    try {
      await f.manager.receive(incoming('work'));
      await f.manager.idle();
      const session = f.store.list()[0]!;
      assert.equal(session.status, 'idle');
      assert.equal(session.nativeId, 'keep-native');
      assert.equal(f.agent.inputs.length, 1);
      const events = f.store.events(session.id);
      const timeout = JSON.parse(events.find((e) => e.type === 'turn_timeout')!.text);
      assert.equal(timeout.kind, kind);
      assert.equal(timeout.limitMs, 200);
      assert.ok(timeout.runId);
      assert.ok(events.some((e) => e.type === 'assistant' && e.text === 'Saved partial result'));
      assert.ok(
        events.some((e) => e.type === 'agent_run' && JSON.parse(e.text).status === 'interrupted'),
      );
      assert.match(
        f.channel.sent.at(-1)!.text,
        kind === 'idle' ? /未收到 Agent 活动/ : /总时长上限/,
      );
      f.config.turnIdleTimeoutMs = 5000;
      f.config.turnTimeoutMs = 5000;
      f.agent.handler = async (run) => {
        assert.equal(run.session.nativeId, 'keep-native');
      };
      await f.manager.receive(incoming('继续'));
      await f.manager.idle();
      assert.equal(f.agent.inputs.length, 2);
      assert.equal(f.agent.inputs[1]!.text, '继续');
      assert.equal(f.store.get(session.id)?.status, 'idle');
    } finally {
      await f.cleanup();
    }
  });
}

test('approval wait uses interaction timeout instead of the native idle timeout', async () => {
  const f = fixture();
  f.config.turnIdleTimeoutMs = 100;
  f.config.interactionTimeoutMs = 2000;
  f.agent.handler = async (run) => {
    await run.hooks.ask({ kind: 'approval', title: 'Continue tests', detail: 'tests' }, run.signal);
    run.hooks.text('Approved');
  };
  try {
    await f.manager.receive(incoming('work'));
    await until(() => f.manager.interactions().length === 1);
    const request = f.manager.interactions()[0]!;
    await delay(300);
    assert.equal(f.manager.interactions().length, 1);
    f.manager.answer(request.sessionId, request.id, { allow: true });
    await f.manager.idle();
    assert.equal(f.store.get(request.sessionId)!.status, 'idle');
    assert.ok(!f.store.events(request.sessionId).some((e) => e.type === 'turn_timeout'));
  } finally {
    await f.cleanup();
  }
});

test(
  'a silent turn is actionable from the dashboard and stale warning controls cannot interrupt progress',
  { timeout: 10_000 },
  async (t) => {
    const f = fixture();
    const started = Promise.withResolvers<void>();
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
    const gate = Promise.withResolvers<void>();
    f.config.turnUnconfirmedTimeoutMs = 3000;
    f.config.turnTimeoutMs = 30000;
    f.config.turnIdleTimeoutMs = 10000;
    f.agent.handler = async (run) => {
      run.hooks.observeProcess?.(() => true);
      run.hooks.tool?.({ id: 'a', name: 'sensitive-command', status: 'running' });
      started.resolve();
      await gate.promise;
    };
    try {
      await f.manager.receive(incoming('work'));
      const id = f.store.list()[0]!.id;
      const view = () => f.manager.taskCatalog().find((n) => n.sessionId === id)?.presentation;
      await started.promise;
      t.mock.timers.tick(1000);
      await new Promise<void>((resolve) => setImmediate(resolve));
      assert.equal(f.store.events(id).filter((e) => e.type === 'turn_warning').length, 1);
      const w = view()?.warning!;
      assert.equal(view()?.action, 'silence');
      assert.ok(w.processAlive);
      assert.ok(
        f.channel.sent.some(
          (m) => m.text.includes('进展未确认') && !m.text.includes('sensitive-command'),
        ),
      );
      f.manager.handleTurnWarning(id, w.id, 'extend');
      assert.ok(view()?.warning?.extended);
      assert.equal(view()?.action, undefined);
      assert.throws(() => f.manager.handleTurnWarning(id, w.id, 'extend'));
      f.agent.inputs[0]!.hooks.outputActivity?.();
      assert.equal(view()?.warning, undefined);
      assert.throws(() => f.manager.handleTurnWarning(id, w.id, 'stop'));
      assert.ok(!f.agent.inputs[0]!.signal.aborted);
    } finally {
      gate.resolve();
      await f.cleanup();
    }
  },
);
