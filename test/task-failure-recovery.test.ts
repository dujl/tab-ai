import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fixture, incoming, until } from './helpers.js';

const unsupported = JSON.stringify({
  status: 400,
  error: {
    code: 'model_not_found',
    subreason: 'model_not_in_accessible_catalog',
    message: "The 'bad-model' model is not supported when using Codex with a ChatGPT account.",
  },
});
async function setup() {
  const f = fixture();
  f.agent.handler = async (run) => {
    run.hooks.nativeId('native-test');
  };
  const source = f.store.create(incoming('').route, 'codex', f.dir);
  const parent = await f.manager.createTask({
    sourceSessionId: source.id,
    key: randomUUID(),
    title: 'parent',
    objective: 'coordinate',
    workspace: f.dir,
    agent: 'codex',
  });
  await until(() => f.store.taskRecord(parent.id)?.state === 'waiting');
  const child = await f.manager.tasks.createChild(parent.sessionId!, {
    key: 'child',
    title: 'child',
    objective: 'repair test',
    criteria: 'verified',
    start: false,
  });
  return { ...f, parent, child };
}
async function fail(f: Awaited<ReturnType<typeof setup>>) {
  f.agent.handler = async (run) => {
    if (run.session.id === f.child.sessionId) throw new Error(unsupported);
  };
  await f.manager.receive({ ...incoming('start child'), route: f.child.route });
  await until(() => f.store.taskRecord(f.child.id)?.state === 'blocked');
  await f.manager.idle();
}

test('model rejection retains an actionable cause and unchanged continuation starts no native turn', async () => {
  const f = await setup();
  try {
    await fail(f);
    const task = f.store.taskRecord(f.child.id)!;
    assert.equal(task.failure?.kind, 'model');
    assert.equal(task.failure?.model, 'bad-model');
    assert.equal(task.failure?.code, 'model_not_found');
    const count = f.agent.inputs.filter((r) => r.session.id === f.child.sessionId).length;
    assert.throws(() => f.manager.tasks.resume(task.id), /模型|配置/);
    await f.manager.idle();
    assert.equal(f.agent.inputs.filter((r) => r.session.id === f.child.sessionId).length, count);
    assert.equal(f.store.taskJobs().find((j) => j.taskId === task.id)?.outcome, 'failed');
  } finally {
    await f.cleanup();
  }
});

test('a failed child notifies its idle parent through a control event without a formal report', async () => {
  const f = await setup();
  try {
    await fail(f);
    await until(() =>
      f.agent.inputs.some(
        (r) => r.session.id === f.parent.sessionId && r.text.includes('child_failed'),
      ),
    );
    const packet = f.agent.inputs.find(
      (r) => r.session.id === f.parent.sessionId && r.text.includes('child_failed'),
    )!;
    assert.match(packet.text, /model_not_found/);
    assert.equal(f.store.taskRecord(f.child.id)?.revision, 0);
    assert.equal(f.store.taskRecord(f.child.id)?.result, undefined);
    assert.ok(!f.store.taskJobs().some((j) => j.parentReport));
  } finally {
    await f.cleanup();
  }
});

test('a child failure does not wake an explicitly stopped parent', async () => {
  const f = await setup();
  try {
    f.manager.tasks.pause(f.parent.id);
    // The child can still be diagnosed, but no automatic work is allowed after this explicit stop.
    const c = f.store.taskRecord(f.child.id)!;
    c.state = 'running';
    f.store.saveTask(c);
    f.store.event(c.sessionId!, 'error', unsupported);
    f.manager.tasks.turnFinished(c.sessionId!, 'failed');
    await f.manager.idle();
    assert.ok(!f.agent.inputs.some((r) => r.text.includes('child_failed')));
    const diagnosis = await f.manager.tasks.diagnose(f.parent.sessionId!, c.id);
    assert.equal(diagnosis.failure?.kind, 'model');
  } finally {
    await f.cleanup();
  }
});

test('corrected model recovery preserves task and native identity and deduplicates the request', async () => {
  const f = await setup();
  try {
    await fail(f);
    Object.assign(f.agent, {
      async models() {
        return [{ id: 'good-model', label: 'Good', isDefault: true, efforts: [] }];
      },
      async executionConfig() {
        return { model: 'bad-model', source: 'native-user-config', version: 'v1' };
      },
    });
    const task = f.store.taskRecord(f.child.id)!;
    const session = f.store.get(task.sessionId!)!;
    const oldNative = session.nativeId;
    const request = {
      failureId: task.failure!.id,
      key: 'repair-once',
      expectedStageId: session.currentStageId!,
      expectedRevision: session.settingsRevision ?? 0,
      action: 'default-model' as const,
    };
    f.agent.handler = async () => {};
    const a = await f.manager.tasks.recover(f.parent.sessionId!, task.id, request);
    const b = await f.manager.tasks.recover(f.parent.sessionId!, task.id, request);
    assert.equal(a.id, b.id);
    await until(() => f.store.taskRecord(task.id)?.state === 'waiting');
    assert.equal(f.store.get(session.id)?.settings?.model, 'good-model');
    assert.equal(f.store.get(session.id)?.nativeId, oldNative);
    assert.equal(f.store.taskJobs().filter((j) => j.recoveryId === a.id).length, 1);
    assert.equal(f.store.taskRecord(task.id)?.recoveries?.at(-1)?.state, 'succeeded');
    assert.ok(f.store.taskJobs().some((j) => j.taskId === task.id && j.outcome === 'failed'));
  } finally {
    await f.cleanup();
  }
});

test('a saved replacement is checked again and continues once with its provider, effort and draft', async () => {
  const f = await setup();
  try {
    const s = f.store.get(f.child.sessionId!)!;
    s.settings = { model: 'bad-model' };
    s.settingsRevision = 2;
    f.store.save(s);
    await fail(f);
    const task = f.store.taskRecord(f.child.id)!;
    assert.equal(task.failure?.settingsRevision, 2);
    const replacement = { model: 'good-model', provider: 'test', effort: 'high' };
    let available = true;
    Object.assign(f.agent, {
      async models() {
        return [
          {
            id: available ? replacement.model : 'different-model',
            label: 'Good',
            provider: 'test',
            defaultEffort: 'low',
            efforts: [
              { id: 'low', label: 'Low' },
              { id: 'high', label: 'High' },
            ],
          },
        ];
      },
    });
    await f.manager.settings.load(s.id);
    f.manager.settings.save(s.id, replacement, 2);
    const request = {
      failureId: task.failure!.id,
      key: 'composer-continue',
      expectedStageId: s.currentStageId!,
      expectedRevision: 3,
      action: 'retry' as const,
      text: '核对已完成的部分，继续验证',
    };
    const runs = () => f.agent.inputs.filter((r) => r.session.id === s.id);
    const count = runs().length;
    available = false;
    await assert.rejects(f.manager.tasks.recover(s.id, task.id, request), /模型不在/);
    assert.equal(f.store.taskRecord(task.id)?.state, 'blocked');
    assert.equal(runs().length, count);
    available = true;
    f.agent.handler = async () => {};
    const first = await f.manager.tasks.recover(s.id, task.id, request);
    const again = await f.manager.tasks.recover(s.id, task.id, request);
    assert.equal(first.id, again.id);
    await until(() => f.store.taskRecord(task.id)?.recoveries?.at(-1)?.state === 'succeeded');
    assert.equal(runs().length, count + 1);
    assert.deepEqual(runs().at(-1)?.session.settings, replacement);
    assert.equal(runs().at(-1)?.text.split(request.text).length, 2);
    assert.equal(f.store.get(s.id)?.settingsRevision, 3);
  } finally {
    await f.cleanup();
  }
});

test('explicit model selection cannot be replaced by automatic default recovery', async () => {
  const f = await setup();
  try {
    const session = f.store.get(f.child.sessionId!)!;
    session.settings = { model: 'bad-model' };
    f.store.save(session);
    await fail(f);
    const task = f.store.taskRecord(f.child.id)!;
    await assert.rejects(
      f.manager.tasks.recover(f.parent.sessionId!, task.id, {
        failureId: task.failure!.id,
        key: 'fixed-model',
        expectedStageId: session.currentStageId!,
        expectedRevision: 0,
        action: 'default-model',
      }),
      /显式|指定/,
    );
    assert.equal(f.store.get(session.id)?.settings?.model, 'bad-model');
  } finally {
    await f.cleanup();
  }
});

test('stopping the parent during model diagnosis prevents child configuration and execution changes', async () => {
  const f = await setup();
  try {
    await fail(f);
    let entered!: () => void, release!: () => void;
    const ready = new Promise<void>((r) => {
      entered = r;
    });
    const gate = new Promise<void>((r) => {
      release = r;
    });
    Object.assign(f.agent, {
      async executionConfig() {
        entered();
        await gate;
        return { model: 'bad-model' };
      },
      async models() {
        return [{ id: 'good-model', isDefault: true, label: 'Good', efforts: [] }];
      },
    });
    const task = f.store.taskRecord(f.child.id)!,
      session = f.store.get(task.sessionId!)!;
    const pending = f.manager.tasks.recover(f.parent.sessionId!, task.id, {
      failureId: task.failure!.id,
      key: 'race-stop',
      expectedStageId: session.currentStageId!,
      expectedRevision: 0,
      action: 'default-model',
    });
    await ready;
    f.manager.tasks.pause(f.parent.id);
    release();
    await assert.rejects(pending, /停止|关闭|绑定/);
    assert.equal(f.store.get(session.id)?.settings, undefined);
    assert.ok(!f.store.taskJobs().some((j) => j.recoveryId));
  } finally {
    await f.cleanup();
  }
});

test('failure notices wait for a busy parent and never interrupt its current turn', async () => {
  const f = await setup();
  try {
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    f.agent.handler = async (run) => {
      if (run.text.startsWith('busy parent')) {
        await gate;
        return;
      }
      if (run.session.id === f.child.sessionId) throw new Error(unsupported);
    };
    await f.manager.receive({ ...incoming('busy parent'), route: f.parent.route });
    await until(() => f.store.get(f.parent.sessionId!)?.status === 'running');
    await f.manager.receive({ ...incoming('start child'), route: f.child.route });
    await until(() => f.store.taskJobs().some((j) => j.control?.childId === f.child.id));
    assert.equal(f.agent.inputs.filter((r) => r.text.includes('child_failed')).length, 0);
    assert.equal(f.store.get(f.parent.sessionId!)?.status, 'running');
    release();
    await until(() => f.agent.inputs.some((r) => r.text.includes('child_failed')));
  } finally {
    await f.cleanup();
  }
});

test('an unknown execution result requires reconciliation before retry', async () => {
  const f = await setup();
  try {
    f.agent.handler = async (run) => {
      if (run.session.id === f.child.sessionId) {
        run.hooks.tool?.({ id: 'write', name: 'write receipt', status: 'running' });
        throw Error('execution failed after write');
      }
    };
    await f.manager.receive({ ...incoming('start child'), route: f.child.route });
    await until(() => f.store.taskRecord(f.child.id)?.state === 'blocked');
    await f.manager.idle();
    const task = f.store.taskRecord(f.child.id)!,
      s = f.store.get(task.sessionId!)!;
    const request = {
      failureId: task.failure!.id,
      key: 'unknown-result',
      expectedStageId: s.currentStageId!,
      expectedRevision: 0,
      action: 'retry' as const,
    };
    await assert.rejects(f.manager.tasks.recover(f.parent.sessionId!, task.id, request), /核对/);
    assert.equal(f.store.taskRecord(task.id)?.state, 'blocked');
  } finally {
    await f.cleanup();
  }
});

test('safe preflight transient retries stop at the configured budget and notify once', async () => {
  const f = await setup();
  try {
    const { AgentPreflightError } = await import('../src/core/types.js');
    let attempts = 0;
    f.agent.handler = async (run) => {
      if (run.session.id === f.child.sessionId) {
        attempts++;
        throw new AgentPreflightError('503 temporary connection failure');
      }
    };
    // Zero delay exercises the production retry budget without slowing the regression.
    const { TaskRecovery } = await import('../src/core/task-recovery.js');
    f.manager.tasks.recovery = new TaskRecovery(
      f.store,
      f.manager.tasks,
      f.manager.settings,
      {
        codex: f.agent,
        agy: f.agent,
        traecli: f.agent,
        claude: f.agent,
        opencode: f.agent,
        pi: f.agent,
      },
      () => false,
      () => false,
      { transientRetries: 3, transientDelayMs: 0 },
    );
    await f.manager.receive({ ...incoming('start child'), route: f.child.route });
    await until(() => attempts === 4);
    await until(() => f.agent.inputs.some((r) => r.text.includes('child_failed')));
    await f.manager.idle();
    assert.equal(attempts, 4);
    assert.equal(f.store.taskRecord(f.child.id)?.state, 'blocked');
    assert.equal(f.store.taskRecord(f.child.id)?.failure?.attempts, 4);
    assert.equal(f.store.taskRecord(f.child.id)?.recoveries?.length, 3);
    assert.equal(f.agent.inputs.filter((r) => r.text.includes('child_failed')).length, 1);
  } finally {
    await f.cleanup();
  }
});

test('supplemental input is retained for diagnosis without rerunning an unsupported model', async () => {
  const f = await setup();
  try {
    await fail(f);
    const count = f.agent.inputs.filter((r) => r.session.id === f.child.sessionId).length;
    f.manager.tasks.enqueueUser(f.child.sessionId!, '模型目录已变化，请检查配置', 'same-input');
    f.manager.tasks.enqueueUser(f.child.sessionId!, '模型目录已变化，请检查配置', 'same-input');
    await f.manager.idle();
    assert.equal(f.agent.inputs.filter((r) => r.session.id === f.child.sessionId).length, count);
    assert.equal(f.store.taskRecord(f.child.id)?.diagnosticInputs?.length, 1);
    assert.equal(
      f.store.taskRecord(f.child.id)?.diagnosticInputs?.[0]?.text,
      '模型目录已变化，请检查配置',
    );
  } finally {
    await f.cleanup();
  }
});

test('dashboard recovery authenticates, rejects stale settings and never broadens execution permissions', async () => {
  const f = await setup();
  const { createDashboard } = await import('../src/web/server.js');
  const server = createDashboard(f.manager, 'recovery-token');
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(server.address() as import('node:net').AddressInfo).port}`;
  try {
    await fail(f);
    assert.equal((await fetch(`${base}/api/tasks/${f.child.id}/diagnose`)).status, 401);
    const response = await fetch(`${base}/api/tasks/${f.child.id}/diagnose`, {
      headers: { Authorization: 'Bearer recovery-token' },
    });
    assert.equal(response.status, 200);
    const diagnosis = (await response.json()) as {
      failure: { id: string };
      expectedStageId: string;
      expectedRevision: number;
    };
    const stale = await fetch(`${base}/api/tasks/${f.child.id}/recover`, {
      method: 'POST',
      headers: { Authorization: 'Bearer recovery-token', 'Content-Type': 'application/json' },
      body: JSON.stringify({
        failureId: diagnosis.failure.id,
        expectedStageId: diagnosis.expectedStageId,
        expectedRevision: diagnosis.expectedRevision + 1,
        key: 'stale',
        action: 'default-model',
      }),
    });
    assert.equal(stale.status, 400);
    assert.equal(f.store.taskRecord(f.child.id)?.state, 'blocked');
    assert.equal(f.store.get(f.child.sessionId!)?.executionPolicy, undefined);
    assert.ok(!f.store.taskJobs().some((j) => j.recoveryId));
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    await f.cleanup();
  }
});

test('pausing the child during diagnosis cannot be overwritten by recovery', async () => {
  const f = await setup();
  try {
    await fail(f);
    let entered!: () => void, release!: () => void;
    const ready = new Promise<void>((r) => {
      entered = r;
    });
    const gate = new Promise<void>((r) => {
      release = r;
    });
    Object.assign(f.agent, {
      async executionConfig() {
        entered();
        await gate;
        return { model: 'bad-model' };
      },
      async models() {
        return [{ id: 'good-model', isDefault: true, label: 'Good', efforts: [] }];
      },
    });
    const t = f.store.taskRecord(f.child.id)!,
      s = f.store.get(t.sessionId!)!;
    const pending = f.manager.tasks.recover(f.parent.sessionId!, t.id, {
      failureId: t.failure!.id,
      key: 'pause-child',
      expectedStageId: s.currentStageId!,
      expectedRevision: 0,
      action: 'default-model',
    });
    await ready;
    f.manager.tasks.pause(t.id);
    release();
    await assert.rejects(pending, /停止|暂停|关闭/);
    assert.equal(f.store.taskRecord(t.id)?.state, 'paused');
    assert.equal(f.store.get(s.id)?.settings, undefined);
  } finally {
    await f.cleanup();
  }
});

test('legacy continuation cannot bypass an unknown-result reconciliation requirement', async () => {
  const f = await setup();
  try {
    f.agent.handler = async (run) => {
      if (run.session.id === f.child.sessionId) {
        run.hooks.tool?.({ id: 'write', name: 'write external receipt', status: 'running' });
        throw Error('connection lost after write');
      }
    };
    await f.manager.receive({ ...incoming('start child'), route: f.child.route });
    await until(() => f.store.taskRecord(f.child.id)?.state === 'blocked');
    await f.manager.idle();
    const count = f.agent.inputs.filter((r) => r.session.id === f.child.sessionId).length;
    assert.throws(() => f.manager.tasks.resume(f.child.id), /核对|对账/);
    assert.equal(f.agent.inputs.filter((r) => r.session.id === f.child.sessionId).length, count);
  } finally {
    await f.cleanup();
  }
});

test('a queued recovery rechecks its target binding before native dispatch', async () => {
  const f = await setup();
  try {
    await fail(f);
    Object.assign(f.agent, {
      async executionConfig() {
        return { model: 'bad-model' };
      },
      async models() {
        return [{ id: 'good-model', isDefault: true, label: 'Good', efforts: [] }];
      },
    });
    const t = f.store.taskRecord(f.child.id)!,
      s = f.store.get(t.sessionId!)!;
    f.config.maxConcurrentRuns = 0;
    const r = await f.manager.tasks.recover(f.parent.sessionId!, t.id, {
      failureId: t.failure!.id,
      key: 'queued-rebind',
      expectedStageId: s.currentStageId!,
      expectedRevision: 0,
      action: 'default-model',
    });
    const count = f.agent.inputs.filter((i) => i.session.id === s.id).length;
    f.store.create(s.route, 'codex', f.dir);
    f.config.maxConcurrentRuns = 2;
    f.manager.tasks.kick();
    await until(() =>
      f.store.taskJobs().some((j) => j.recoveryId === r.id && j.state === 'cancelled'),
    );
    assert.equal(f.agent.inputs.filter((i) => i.session.id === s.id).length, count);
    assert.equal(f.store.taskRecord(t.id)?.recoveries?.at(-1)?.state, 'failed');
  } finally {
    await f.cleanup();
  }
});

test('a recovery timeout never records successful recovery', async () => {
  const f = await setup();
  try {
    await fail(f);
    Object.assign(f.agent, {
      async executionConfig() {
        return { model: 'bad-model' };
      },
      async models() {
        return [{ id: 'good-model', isDefault: true, label: 'Good', efforts: [] }];
      },
    });
    const t = f.store.taskRecord(f.child.id)!,
      s = f.store.get(t.sessionId!)!;
    f.config.turnTimeoutMs = 80;
    f.agent.handler = async (run) => {
      if (run.session.id === s.id)
        await new Promise<void>((r) =>
          run.signal.addEventListener('abort', () => r(), { once: true }),
        );
    };
    await f.manager.tasks.recover(f.parent.sessionId!, t.id, {
      failureId: t.failure!.id,
      key: 'recovery-timeout',
      expectedStageId: s.currentStageId!,
      expectedRevision: 0,
      action: 'default-model',
    });
    await until(() => f.store.taskRecord(t.id)?.recoveries?.at(-1)?.state === 'failed');
    assert.equal(f.store.taskRecord(t.id)?.state, 'blocked');
    assert.equal(f.store.taskJobs().find((j) => j.recoveryId)?.outcome, 'timed-out');
    assert.ok(f.store.taskRecord(t.id)?.failure);
  } finally {
    await f.cleanup();
  }
});

test('restart of a running recovery replaces the old safe failure with unknown current effects', async () => {
  const f = await setup();
  let reopened: import('../src/core/store.js').Store | undefined;
  try {
    await fail(f);
    Object.assign(f.agent, {
      async executionConfig() {
        return { model: 'bad-model' };
      },
      async models() {
        return [{ id: 'good-model', isDefault: true, label: 'Good', efforts: [] }];
      },
    });
    const t = f.store.taskRecord(f.child.id)!,
      s = f.store.get(t.sessionId!)!;
    f.config.maxConcurrentRuns = 0;
    const r = await f.manager.tasks.recover(f.parent.sessionId!, t.id, {
      failureId: t.failure!.id,
      key: 'recovery-crash',
      expectedStageId: s.currentStageId!,
      expectedRevision: 0,
      action: 'default-model',
    });
    const j = f.store.taskJobs().find((j) => j.recoveryId === r.id)!;
    j.state = 'running';
    f.store.saveTaskJob(j);
    await f.manager.close();
    const { Store } = await import('../src/core/store.js');
    reopened = new Store(f.config.dataDir);
    const recovered = reopened.taskRecord(t.id)!;
    assert.equal(recovered.failure?.effects, 'unknown');
    assert.equal(recovered.failure?.reconciliationRequired, true);
    assert.notEqual(recovered.failure?.id, t.failure?.id);
    assert.equal(recovered.recoveries?.at(-1)?.state, 'failed');
    assert.equal(reopened.taskJobs().find((j) => j.recoveryId === r.id)?.outcome, 'interrupted');
  } finally {
    reopened?.close();
    await f.cleanup();
  }
});

test('resuming a parent does not replay a descendant with unresolved effects', async () => {
  const f = await setup();
  try {
    f.agent.handler = async (run) => {
      if (run.session.id === f.child.sessionId) {
        run.hooks.tool?.({ id: 'write', name: 'write receipt', status: 'running' });
        throw Error('execution failed after write');
      }
    };
    await f.manager.receive({ ...incoming('start child'), route: f.child.route });
    await until(() => f.store.taskRecord(f.child.id)?.state === 'blocked');
    await f.manager.idle();
    const count = f.agent.inputs.filter((i) => i.session.id === f.child.sessionId).length;
    f.manager.tasks.pause(f.parent.id);
    f.manager.tasks.resume(f.parent.id);
    await f.manager.idle();
    assert.equal(f.agent.inputs.filter((i) => i.session.id === f.child.sessionId).length, count);
    assert.equal(f.store.taskRecord(f.child.id)?.state, 'blocked');
  } finally {
    await f.cleanup();
  }
});

test('a failed stale recovery can be repaired again with one new work item', async () => {
  const f = await setup();
  try {
    await fail(f);
    Object.assign(f.agent, {
      async executionConfig() {
        return { model: 'bad-model' };
      },
      async models() {
        return [
          { id: 'good-model', isDefault: true, label: 'Good', efforts: [] },
          { id: 'second-model', label: 'Second', efforts: [] },
        ];
      },
    });
    const t = f.store.taskRecord(f.child.id)!,
      s = f.store.get(t.sessionId!)!;
    f.config.maxConcurrentRuns = 0;
    const r = await f.manager.tasks.recover(f.parent.sessionId!, t.id, {
      failureId: t.failure!.id,
      key: 'first-stale',
      expectedStageId: s.currentStageId!,
      expectedRevision: 0,
      action: 'default-model',
    });
    const changed = f.store.get(s.id)!;
    changed.settingsRevision = (changed.settingsRevision ?? 0) + 1;
    f.store.save(changed);
    f.config.maxConcurrentRuns = 2;
    f.manager.tasks.kick();
    await until(() => f.store.taskRecord(t.id)?.recoveries?.at(-1)?.state === 'failed');
    f.config.maxConcurrentRuns = 0;
    const next = await f.manager.tasks.recover(f.parent.sessionId!, t.id, {
      failureId: t.failure!.id,
      key: 'second-fixed',
      expectedStageId: s.currentStageId!,
      expectedRevision: changed.settingsRevision!,
      action: 'model',
      model: 'second-model',
    });
    assert.notEqual(next.id, r.id);
    assert.equal(f.store.taskJobs().filter((j) => j.recoveryId === next.id).length, 1);
  } finally {
    await f.cleanup();
  }
});

test('a parent cannot override an already stopped child', async () => {
  const f = await setup();
  try {
    await fail(f);
    const s = f.store.get(f.child.sessionId!)!;
    s.stopped = true;
    f.store.save(s);
    const t = f.store.taskRecord(f.child.id)!;
    const count = f.agent.inputs.filter((r) => r.session.id === s.id).length;
    await assert.rejects(
      f.manager.tasks.recover(f.parent.sessionId!, t.id, {
        failureId: t.failure!.id,
        key: 'override-stopped',
        expectedStageId: s.currentStageId!,
        expectedRevision: 0,
        action: 'reconcile',
        text: '已核对没有工具执行',
      }),
      /停止|暂停/,
    );
    assert.equal(f.store.get(s.id)?.stopped, true);
    assert.equal(f.agent.inputs.filter((r) => r.session.id === s.id).length, count);
  } finally {
    await f.cleanup();
  }
});

test('explicit user reconciliation is available after the agent repair budget is exhausted', async () => {
  const f = await setup();
  try {
    f.agent.handler = async (run) => {
      if (run.session.id === f.child.sessionId) {
        run.hooks.tool?.({ id: 'write', name: 'write receipt', status: 'running' });
        throw Error('execution failed after write');
      }
    };
    await f.manager.receive({ ...incoming('start child'), route: f.child.route });
    await until(() => f.store.taskRecord(f.child.id)?.state === 'blocked');
    await f.manager.idle();
    const t = f.store.taskRecord(f.child.id)!,
      s = f.store.get(t.sessionId!)!;
    t.recoveries = [1, 2].map((n) => ({
      id: randomUUID(),
      key: `old-${n}`,
      failureId: t.failure!.id,
      episodeId: t.failure!.episodeId,
      action: 'reconcile',
      state: 'failed',
      actor: f.parent.sessionId!,
      source: 'explicit',
      message: 'agent attempt exhausted',
      at: Date.now(),
    }));
    f.store.saveTask(t);
    f.agent.handler = async () => {};
    const r = await f.manager.tasks.recover(s.id, t.id, {
      failureId: t.failure!.id,
      key: 'explicit-human-reconciliation',
      expectedStageId: s.currentStageId!,
      expectedRevision: 0,
      action: 'reconcile',
      text: '用户已独立核对写入回执，原写入已完成；只继续剩余检查。',
    });
    await until(() => f.store.taskRecord(t.id)?.recoveries?.at(-1)?.state === 'succeeded');
    assert.equal(f.store.taskJobs().filter((j) => j.recoveryId === r.id).length, 1);
  } finally {
    await f.cleanup();
  }
});

test('a refreshed model catalog can make the original model valid without forcing a rename', async () => {
  const f = await setup();
  try {
    await fail(f);
    Object.assign(f.agent, {
      async executionConfig() {
        return { model: 'bad-model' };
      },
      async models() {
        return [{ id: 'bad-model', isDefault: true, label: 'Now available', efforts: [] }];
      },
    });
    const t = f.store.taskRecord(f.child.id)!,
      s = f.store.get(t.sessionId!)!;
    f.agent.handler = async () => {};
    await f.manager.tasks.recover(s.id, t.id, {
      failureId: t.failure!.id,
      key: 'catalog-now-valid',
      expectedStageId: s.currentStageId!,
      expectedRevision: 0,
      action: 'retry',
    });
    await until(() => f.store.taskRecord(t.id)?.recoveries?.at(-1)?.state === 'succeeded');
    assert.equal(f.store.get(s.id)?.settings?.model, 'bad-model');
  } finally {
    await f.cleanup();
  }
});

test('automatic recovery preserves the consecutive automatic-work counter', async () => {
  const f = await setup();
  try {
    await fail(f);
    Object.assign(f.agent, {
      async executionConfig() {
        return { model: 'bad-model' };
      },
      async models() {
        return [{ id: 'good-model', isDefault: true, label: 'Good', efforts: [] }];
      },
    });
    const t = f.store.taskRecord(f.child.id)!,
      s = f.store.get(t.sessionId!)!;
    t.automaticTurns = 39;
    f.store.saveTask(t);
    f.agent.handler = async () => {};
    await f.manager.tasks.recovery!.recover(
      s.id,
      t.id,
      {
        failureId: t.failure!.id,
        key: 'automatic-budget',
        expectedStageId: s.currentStageId!,
        expectedRevision: 0,
        action: 'default-model',
      },
      undefined,
      'automatic',
    );
    await until(() => f.store.taskRecord(t.id)?.recoveries?.at(-1)?.state === 'succeeded');
    assert.equal(f.store.taskRecord(t.id)?.automaticTurns, 40);
  } finally {
    await f.cleanup();
  }
});

test('legacy blocked tasks expose their recorded model cause without starting work', async () => {
  const f = await setup();
  try {
    const t = f.store.taskRecord(f.child.id)!;
    t.state = 'blocked';
    t.error = '本轮未完成';
    f.store.saveTask(t);
    f.store.event(t.sessionId!, 'error', unsupported);
    const view = f.manager.tasks.snapshot().find((t) => t.id === f.child.id)!;
    assert.equal(view.failure?.kind, 'model');
    assert.equal(view.failure?.model, 'bad-model');
    assert.equal(view.state, 'blocked');
    assert.equal(f.agent.inputs.filter((r) => r.session.id === f.child.sessionId).length, 0);
  } finally {
    await f.cleanup();
  }
});

test('first recovery after restart commits before scheduling and keeps the original native session', async () => {
  const f = fixture();
  try {
    const { taskFailure } = await import('../src/core/task-failure.js');
    const s = f.store.create(incoming('').route, 'codex', f.dir);
    f.manager.tasks.adoptSession(s.id);
    const session = f.store.get(s.id)!;
    session.status = 'interrupted';
    session.nativeId = 'saved-native';
    f.store.save(session);
    const task = f.manager.tasks.forSession(s.id)!;
    task.state = 'blocked';
    task.failure = taskFailure(session, new Error('服务正在关闭'), true);
    f.store.saveTask(task);
    const request = {
      failureId: task.failure.id,
      key: 'resume-after-restart',
      expectedStageId: session.currentStageId!,
      expectedRevision: session.settingsRevision ?? 0,
      action: 'reconcile' as const,
      text: '上次命令成功，请从校验开始',
    };
    await assert.rejects(
      f.manager.tasks.recover(s.id, task.id, { ...request, text: '  ' }),
      /核对/,
    );
    assert.equal(f.agent.inputs.length, 0);
    f.agent.handler = async () => {};
    const first = await f.manager.tasks.recover(s.id, task.id, request);
    const again = await f.manager.tasks.recover(s.id, task.id, request);
    assert.equal(again.id, first.id);
    await until(() => f.store.taskRecord(task.id)?.recoveries?.at(-1)?.state === 'succeeded');
    assert.equal(f.agent.inputs.length, 1);
    assert.equal(f.agent.inputs[0]!.session.nativeId, 'saved-native');
    assert.ok(f.agent.inputs[0]!.text.includes(request.text));
    assert.equal(f.store.events(s.id).filter((e) => e.type === 'task_recovery').length, 1);
  } finally {
    await f.cleanup();
  }
});

test('only legacy variant rejections with an undispatched input can skip reconciliation', async () => {
  const f = fixture();
  try {
    const { taskFailure } = await import('../src/core/task-failure.js');
    const error = 'error resuming thread: model `Ark` does not provide backend variant `max`';
    for (const scenario of ['prepared', 'submitted', 'tool', 'missing']) {
      const s = f.store.create(incoming('', 'alice', scenario).route, 'traecli', f.dir);
      f.manager.tasks.adoptSession(s.id);
      const session = f.store.get(s.id)!;
      const task = f.manager.tasks.forSession(s.id)!;
      task.state = 'blocked';
      f.store.event(s.id, 'agent_run', JSON.stringify({ status: 'running' }));
      if (scenario !== 'missing')
        f.store.event(
          s.id,
          'agent_input',
          JSON.stringify({ status: scenario === 'submitted' ? 'submitted' : 'prepared' }),
        );
      if (scenario === 'tool') f.store.event(s.id, 'agent_tool', '{}');
      f.store.event(s.id, 'error', error);
      task.failure = taskFailure(session, new Error(error), true);
      f.store.saveTask(task);
      const updated = f.manager.tasks.snapshot().find((t) => t.id === task.id)!.failure!;
      assert.equal(updated.id, task.failure.id);
      assert.equal(updated.effects, scenario === 'prepared' ? 'none' : 'unknown');
      if (scenario === 'prepared') assert.equal(updated.code, 'inherited_model_variant');
      assert.equal(f.agent.inputs.length, 0);
    }
  } finally {
    await f.cleanup();
  }
});
