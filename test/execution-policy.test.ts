import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  copyFileSync,
  readFileSync,
  writeFileSync,
  unlinkSync,
  symlinkSync,
} from 'node:fs';
import { join } from 'node:path';
import type { ApprovalEvidence } from '../src/core/approval-risk.js';
import { loadConfig } from '../src/config.js';
import {
  executionPolicySchema,
  executionNativePolicy,
  executionSandbox,
  validateExecutionPolicy,
  verifyAppServerExecution,
  type ExecutionCapabilities,
} from '../src/core/execution-policy.js';
import { nativeApprovalPolicy, nativeApprovalReviewer } from '../src/core/approval-policy.js';
import { approvalControlMode } from '../src/core/approval-control.js';
import { CodexAdapter } from '../src/agents/codex.js';
import { TraecliAdapter } from '../src/agents/traecli.js';
import { ClaudeAdapter, type ClaudeQuery } from '../src/agents/claude.js';
import { AgyAdapter } from '../src/agents/agy.js';
import { until } from './helpers.js';
import { OpenCodeAdapter } from '../src/agents/opencode.js';
import { createDashboard } from '../src/web/server.js';
import { Manager } from '../src/core/manager.js';
import { Store } from '../src/core/store.js';
import { fixture, incoming } from './helpers.js';
import type { AgentRun, Session } from '../src/core/types.js';

const capabilities: ExecutionCapabilities = {
  presets: ['inherit', 'ask', 'risk', 'quiet', 'native-auto'],
  boundaries: ['inherit', 'read-only', 'workspace', 'unrestricted'],
  source: 'test handshake',
  detail: 'test',
};
const policy = (
  preset: 'quiet' | 'ask' | 'risk' | 'native-auto' | 'inherit',
  boundary: 'inherit' | 'read-only' | 'workspace' | 'unrestricted' = 'inherit',
) => executionPolicySchema.parse({ preset, boundary });
function run(session: Session): AgentRun {
  return {
    session,
    text: 'hello',
    signal: AbortSignal.timeout(15000),
    hooks: {
      nativeId(id) {
        session.nativeId = id;
      },
      text() {},
      activity() {},
      async ask() {
        return { allow: false };
      },
    },
  };
}

test('portable execution policies separate approval from sandbox and reject unsupported combinations', () => {
  for (const agent of ['codex', 'traecli', 'claude', 'agy', 'opencode'] as const) {
    const session = { agent, executionPolicy: policy('quiet', 'inherit') };
    assert.equal(approvalControlMode(session), 'native');
    assert.equal(
      executionNativePolicy(session),
      agent === 'codex' || agent === 'traecli'
        ? 'never'
        : agent === 'claude'
          ? 'bypassPermissions'
          : agent === 'agy'
            ? 'default'
            : undefined,
    );
    assert.equal(executionSandbox(session), undefined);
  }
  const quiet = {
    agent: 'codex' as const,
    executionPolicy: policy('quiet', 'workspace'),
    approvalPolicy: 'untrusted',
  };
  assert.equal(nativeApprovalPolicy(quiet), 'never');
  assert.equal(executionSandbox(quiet), 'workspace-write');
  assert.equal(
    nativeApprovalReviewer({ ...quiet, executionPolicy: policy('native-auto') }),
    'auto_review',
  );
  assert.equal(approvalControlMode({ ...quiet, executionPolicy: policy('risk') }), 'risk-based');
  assert.throws(
    () =>
      validateExecutionPolicy(policy('quiet', 'unrestricted'), {
        ...capabilities,
        boundaries: ['inherit'],
      }),
    /不支持/,
  );
  assert.throws(
    () => validateExecutionPolicy(policy('inherit', 'workspace'), capabilities),
    /沿用/,
  );
  assert.throws(() =>
    executionPolicySchema.parse({
      preset: 'quiet',
      boundary: 'inherit',
      arbitraryFlags: '--unsafe',
    }),
  );
});

test('new TRAE and Codex sessions default to risk review and workspace sandbox', async () => {
  const f = fixture(),
    server = createDashboard(f.manager, 'token');
  f.config.defaultAgent = 'traecli';
  delete f.config.agents.codex.defaultExecutionPolicy;
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const oldMessage = incoming('', 'alice', 'existing');
    const existing = f.store.create(oldMessage.route, 'traecli', f.dir);
    existing.approvalPolicy = 'on-request';
    f.store.save(existing);

    const fromChat = incoming('测试新会话', 'alice', 'new-trae');
    await f.manager.receive(fromChat);
    await f.manager.idle();
    const fresh = f.store.current(fromChat.route)!;
    assert.deepEqual(fresh.executionPolicy, { version: 1, preset: 'risk', boundary: 'workspace' });
    assert.equal(nativeApprovalPolicy(fresh), 'on-request');
    assert.equal(executionSandbox(fresh), 'workspace-write');
    assert.deepEqual(
      f.store.stages.get(fresh.currentStageId!)?.executionPolicy,
      fresh.executionPolicy,
    );
    assert.equal(f.store.get(existing.id)?.executionPolicy, undefined);
    assert.equal(nativeApprovalPolicy(f.store.get(existing.id)!), 'on-request');

    const address = server.address() as { port: number };
    for (const agent of ['traecli', 'codex']) {
      const response = await fetch(`http://127.0.0.1:${address.port}/api/sessions`, {
        method: 'POST',
        headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ agent, workspace: 'default' }),
      });
      assert.equal(response.status, 201);
      const session = (await response.json()) as Session;
      assert.deepEqual(session.executionPolicy, fresh.executionPolicy);
    }
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await f.cleanup();
  }
});

test('an instance can explicitly retain the old TRAE default without changing existing sessions', async () => {
  const f = fixture();
  try {
    const file = join(f.dir, 'manual-config.json');
    writeFileSync(
      file,
      JSON.stringify({
        workspaces: { default: f.dir },
        agents: { traecli: { defaultExecutionPolicy: null } },
      }),
    );
    f.config.agents.traecli = loadConfig(file).agents.traecli;
    assert.equal(f.config.agents.traecli.defaultExecutionPolicy, null);
    const task = await f.manager.createDashboardTask({
      key: 'manual-trae',
      title: '按需审批',
      agent: 'traecli',
    });
    const optedOut = f.store.get(task.sessionId!)!;
    assert.equal(optedOut.executionPolicy, undefined);
    assert.equal(executionSandbox(optedOut), undefined);
    assert.equal(nativeApprovalPolicy(optedOut), 'on-request');

    writeFileSync(
      file,
      JSON.stringify({
        workspaces: { default: f.dir },
        agents: { traecli: { defaultExecutionPolicy: { preset: 'ask', boundary: 'read-only' } } },
      }),
    );
    f.config.agents.traecli = loadConfig(file).agents.traecli;
    const restricted = f.manager.createSession(
      incoming('', 'alice', 'read-only'),
      'traecli',
      f.dir,
    );
    assert.deepEqual(restricted.executionPolicy, {
      version: 1,
      preset: 'ask',
      boundary: 'read-only',
    });
    assert.equal(executionSandbox(restricted), 'read-only');
  } finally {
    await f.cleanup();
  }
});

test('reset preserves the ordinary TRAE session policy for the new stage and its first turn', async () => {
  const f = fixture();
  try {
    const route = incoming('').route;
    const defaults = f.manager.createSession({ route }, 'traecli', f.dir);
    const restricted = f.manager.createSession(
      incoming('', 'alice', 'restricted'),
      'traecli',
      f.dir,
    );
    Object.assign(f.agent, { executionCapabilities: async () => capabilities });
    await f.manager.setExecutionPolicy(
      restricted.id,
      policy('ask', 'read-only'),
      f.manager.approvalPolicyInfo(restricted.id).revision,
    );
    const legacy = f.store.create(incoming('', 'alice', 'legacy').route, 'traecli', f.dir);
    for (const [original, expected] of [
      [defaults, policy('risk', 'workspace')],
      [restricted, policy('ask', 'read-only')],
      [legacy, undefined],
    ] as const) {
      const fresh = await f.manager.resetSession(
        original.id,
        f.manager.resetInfo(original.id).revision,
      );
      assert.notEqual(fresh.id, original.id);
      assert.deepEqual(fresh.executionPolicy, expected);
      assert.deepEqual(f.store.stages.get(fresh.currentStageId!)!.executionPolicy, expected);
      f.manager.submit(fresh.id, '重置后首轮');
      await f.manager.idle();
      assert.equal(f.agent.inputs.at(-1)!.session.id, fresh.id);
      assert.deepEqual(f.agent.inputs.at(-1)!.session.executionPolicy, expected);
    }
  } finally {
    await f.cleanup();
  }
});

test('execution policy API is authenticated, session local, revision guarded and preserves native context and stage', async () => {
  const f = fixture(),
    server = createDashboard(f.manager, 'token');
  Object.assign(f.agent, {
    executionCapabilities: async () => capabilities,
    release: async () => {},
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const headers = { Authorization: 'Bearer token', 'Content-Type': 'application/json' };
  try {
    const a = f.store.create(incoming('', 'alice', '').route, 'codex', f.dir),
      b = f.store.create(incoming('', 'bob', '').route, 'codex', f.dir);
    a.nativeId = 'kept-native';
    f.store.save(a);
    const url = `http://127.0.0.1:${(server.address() as any).port}/api/sessions/${a.id}/approval-policy`;
    const get = () => fetch(url, { headers }).then((r) => r.json()) as Promise<any>;
    let info = await get();
    const revision = info.revision;
    assert.deepEqual(info.promptCounts, []);
    assert.equal(info.executionCapabilities, undefined);
    const detected = (await fetch(url + '?refresh=execution', { headers }).then((r) =>
      r.json(),
    )) as any;
    assert.deepEqual(detected.executionCapabilities, capabilities);
    assert.equal(detected.nativeOptionsLoaded, false);
    assert.equal(detected.revision, revision);
    assert.equal(f.manager.approvalPolicyInfo(b.id).executionCapabilities, undefined);
    assert.equal(
      (
        await fetch(url, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ executionPolicy: policy('quiet', 'unrestricted'), revision }),
        })
      ).status,
      401,
    );
    const result = await fetch(url, {
      method: 'POST',
      headers,
      body: JSON.stringify({ executionPolicy: policy('quiet', 'unrestricted'), revision }),
    });
    assert.equal(result.status, 200, await result.text());
    assert.equal(f.store.get(a.id)!.nativeId, 'kept-native');
    assert.equal(f.store.get(a.id)!.currentStageId, a.currentStageId);
    assert.deepEqual(f.store.get(a.id)!.executionPolicy, policy('quiet', 'unrestricted'));
    assert.equal(f.store.get(b.id)!.executionPolicy, undefined);
    assert.equal(f.store.stages.get(a.currentStageId!)!.executionPolicy?.preset, 'quiet');
    await assert.rejects(f.manager.setExecutionPolicy(a.id, policy('risk'), revision), /变化/);
    info = await get();
    const busy = f.store.get(a.id)!;
    busy.status = 'waiting';
    f.store.save(busy);
    await assert.rejects(
      f.manager.setExecutionPolicy(a.id, policy('risk'), (await get()).revision),
      /先结束/,
    );
    busy.status = 'idle';
    f.store.save(busy);
    assert.equal(
      (
        await fetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify({
            executionPolicy: policy('ask'),
            mode: 'never',
            revision: (await get()).revision,
          }),
        })
      ).status,
      400,
    );
    assert.ok(f.store.events(a.id).some((e) => e.text.includes('execution_policy_changed')));
    await f.manager.receive(incoming('/tab approval execution ask workspace', 'alice', ''));
    assert.equal(f.store.get(a.id)!.executionPolicy?.preset, 'ask');
    assert.equal(f.agent.inputs.length, 0, 'management must not start the task agent');
    await f.manager.receive(incoming('/tab approval execution-menu', 'alice', ''));
    assert.ok(f.channel.sent.at(-1)?.text.includes('执行策略'));
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    await f.cleanup();
  }
});

test('busy execution-policy command queues without approving the current turn and applies before queued input', async () => {
  const f = fixture();
  const route = incoming('', 'alice', 'queue').route;
  const seen: (string | undefined)[] = [];
  let release: (() => void) | undefined;
  Object.assign(f.agent, {
    executionCapabilities: async () => capabilities,
    release: () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  });
  const session = f.store.create(route, 'traecli', f.dir);
  f.manager.tasks.adoptSession(session.id);
  f.agent.handler = async (input) => {
    seen.push(nativeApprovalPolicy(input.session));
    if (seen.length === 1)
      await input.hooks.ask(
        { kind: 'approval', title: '确认测试', detail: 'pytest' },
        input.signal,
      );
  };
  const send = (text: string) => f.manager.receive({ ...incoming(text), route });
  try {
    await send('当前工作');
    await until(() => f.manager.interactions().length === 1);
    const old = f.manager.interactions()[0]!;
    await send('已排队的下一轮');
    await send('/tab approval execution ask workspace');
    await send('/tab approval execution quiet workspace');
    assert.ok(f.channel.sent.at(-1)?.text.includes('已排队'));
    assert.deepEqual(
      f.store.get(session.id)?.pendingExecutionPolicy?.policy,
      policy('quiet', 'workspace'),
    );
    assert.equal(f.store.get(session.id)?.executionPolicy, undefined);
    assert.deepEqual(
      f.manager.interactions().map((i) => i.id),
      [old.id],
    );
    assert.equal(release, undefined);

    f.manager.answer(session.id, old.id, { allow: true });
    await until(() => !!release);
    assert.deepEqual(seen, ['on-request']);
    release!();
    await until(() => seen.length === 2);
    await f.manager.idle();
    assert.deepEqual(seen, ['on-request', 'never']);
    assert.equal(f.store.get(session.id)?.pendingExecutionPolicy, undefined);
    assert.equal(executionSandbox(f.store.get(session.id)!), 'workspace-write');
  } finally {
    release?.();
    await f.cleanup();
  }
});

test('an unsupported queued policy keeps the previous strategy and reports failure after the turn', async () => {
  const f = fixture();
  const route = incoming('', 'alice', 'queue-failure').route;
  let finish: (() => void) | undefined;
  Object.assign(f.agent, {
    executionCapabilities: async () => ({ ...capabilities, presets: ['inherit', 'ask'] }),
  });
  const session = f.store.create(route, 'codex', f.dir);
  f.agent.handler = async () =>
    new Promise<void>((resolve) => {
      finish = resolve;
    });
  try {
    await f.manager.receive({ ...incoming('当前工作'), route });
    await until(() => !!finish);
    const queued = await f.manager.setExecutionPolicy(
      session.id,
      policy('quiet', 'workspace'),
      f.manager.approvalPolicyInfo(session.id).revision,
    );
    assert.deepEqual(queued.pendingExecutionPolicy, policy('quiet', 'workspace'));
    finish!();
    await f.manager.idle();
    assert.equal(f.store.get(session.id)?.executionPolicy, undefined);
    assert.equal(f.store.get(session.id)?.pendingExecutionPolicy, undefined);
    assert.ok(f.channel.sent.some((m) => m.text.includes('执行策略未生效')));
    const info = f.manager.approvalPolicyInfo(session.id);
    assert.equal(info.executionPolicyQueueResult?.state, 'failed');
    assert.match(info.executionPolicyQueueResult.message, /原策略未改变/);
  } finally {
    finish?.();
    await f.cleanup();
  }
});

test('a child session applies a saved queued policy once before its first turn after restart', async () => {
  const f = fixture();
  const route = incoming('', 'alice', 'restart-policy').route;
  const parent = f.manager.createSession(incoming('', 'alice', ''), 'traecli', f.dir);
  const existing = f.manager.createSession({ route }, 'traecli', f.dir);
  f.manager.topics.link(existing, parent, '子会话');
  const queuedPolicy = policy('ask', 'read-only');
  const seen: Session['executionPolicy'][] = [];
  let reopened: Store | undefined;
  let manager: Manager | undefined;
  Object.assign(f.agent, { executionCapabilities: async () => capabilities });
  f.agent.handler = async (run) => {
    seen.push(run.session.executionPolicy);
    if (seen.length === 1)
      await new Promise<void>((resolve) =>
        run.signal.addEventListener('abort', () => resolve(), { once: true }),
      );
  };
  try {
    f.manager.submit(existing.id, '首轮');
    await until(() => seen.length === 1);
    await f.manager.setExecutionPolicy(
      existing.id,
      queuedPolicy,
      f.manager.approvalPolicyInfo(existing.id).revision,
    );
    await f.manager.close();
    reopened = new Store(f.config.dataDir);
    assert.deepEqual(reopened.get(existing.id)?.pendingExecutionPolicy?.policy, queuedPolicy);
    manager = new Manager(
      f.config,
      reopened,
      {
        codex: f.agent,
        traecli: f.agent,
        agy: f.agent,
        claude: f.agent,
        opencode: f.agent,
        pi: f.agent,
      },
      new Map([[f.channel.id, f.channel]]),
    );
    manager.submit(existing.id, '重启后的新一轮');
    await manager.idle();
    assert.deepEqual(seen, [policy('risk', 'workspace'), queuedPolicy]);
    assert.equal(reopened.get(existing.id)?.pendingExecutionPolicy, undefined);
    assert.equal(f.channel.sent.filter((m) => m.text.includes('已保存排队的执行策略')).length, 1);
  } finally {
    await manager?.close();
    reopened?.close();
    await f.cleanup();
  }
});

test('a later explicit switch to manual supersedes an older queued no-approval policy', async () => {
  const f = fixture();
  const route = incoming('', 'alice', 'queue-superseded').route;
  let finish: (() => void) | undefined;
  Object.assign(f.agent, { executionCapabilities: async () => capabilities });
  const session = f.store.create(route, 'traecli', f.dir);
  session.approvalControl = { mode: 'risk-based', revision: 1 };
  f.store.save(session);
  f.agent.handler = async () =>
    new Promise<void>((resolve) => {
      finish = resolve;
    });
  try {
    await f.manager.receive({ ...incoming('当前工作'), route });
    await until(() => !!finish);
    const revision = () => f.manager.approvalPolicyInfo(session.id).revision;
    await f.manager.setExecutionPolicy(session.id, policy('quiet', 'workspace'), revision());
    await f.manager.setApprovalPolicy(session.id, 'on-request', revision(), false, 'manual');
    finish!();
    await f.manager.idle();
    assert.equal(nativeApprovalPolicy(f.store.get(session.id)!), 'on-request');
    assert.equal(approvalControlMode(f.store.get(session.id)!), 'manual');
    assert.equal(
      f.manager.approvalPolicyInfo(session.id).executionPolicyQueueResult?.state,
      'superseded',
    );
  } finally {
    finish?.();
    await f.cleanup();
  }
});

test('capability failure and a native worker race never commit a wider policy', async () => {
  const f = fixture();
  try {
    const s = f.store.create(incoming('').route, 'codex', f.dir);
    Object.assign(f.agent, {
      executionCapabilities: async () => {
        const newer = f.store.get(s.id)!;
        newer.status = 'running';
        f.store.save(newer);
        return capabilities;
      },
    });
    await assert.rejects(
      f.manager.setExecutionPolicy(
        s.id,
        policy('quiet', 'unrestricted'),
        f.manager.approvalPolicyInfo(s.id).revision,
      ),
      /变化/,
    );
    assert.equal(f.store.get(s.id)!.executionPolicy, undefined);
    s.status = 'idle';
    f.store.save(s);
    Object.assign(f.agent, {
      executionCapabilities: async () => ({ ...capabilities, boundaries: ['inherit'] }),
    });
    await assert.rejects(
      f.manager.setExecutionPolicy(
        s.id,
        policy('quiet', 'unrestricted'),
        f.manager.approvalPolicyInfo(s.id).revision,
      ),
      /不支持/,
    );
    assert.equal(f.store.get(s.id)!.executionPolicy, undefined);
  } finally {
    await f.cleanup();
  }
});

test('new TRAE sessions send the default policy and do not start a turn if the receipt broadens the sandbox', async () => {
  const f = fixture(),
    command = join(f.dir, 'native');
  copyFileSync(new URL('./fixtures/fake-traecli.mjs', import.meta.url), command);
  chmodSync(command, 0o755);
  const adapter = new TraecliAdapter(command);
  const trace = () =>
    readFileSync(join(f.dir, 'rpc-trace.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((s) => JSON.parse(s));
  try {
    const session = f.manager.createSession(incoming('', 'alice', 'new-trae'), 'traecli', f.dir);
    await adapter.run(run(session));
    const start = trace().find((e) => e.method === 'thread/start');
    assert.equal(start.params.approvalPolicy, 'on-request');
    assert.equal(start.params.sandbox, 'workspace-write');
    await adapter.release(session.id);
    writeFileSync(join(f.dir, 'execution-policy-mismatch'), '1');
    await assert.rejects(adapter.run(run(session)), /未确认/);
    assert.equal(trace().filter((e) => e.method === 'turn/start').length, 1);
  } finally {
    await adapter.close();
    await f.cleanup();
  }
});

test('Codex verifies native effective state, resumes the same context and recycles changed policy workers', async () => {
  const f = fixture(),
    command = join(f.dir, 'native');
  copyFileSync(new URL('./fixtures/fake-codex.mjs', import.meta.url), command);
  chmodSync(command, 0o755);
  writeFileSync(join(f.dir, 'execution-policy-fixture'), '1');
  const adapter = new CodexAdapter(command);
  try {
    const session = f.store.create(incoming('').route, 'codex', f.dir);
    session.executionPolicy = policy('quiet', 'workspace');
    await adapter.run(run(session));
    const native = session.nativeId;
    session.executionPolicy = policy('ask', 'unrestricted');
    await adapter.run(run(session));
    assert.equal(session.nativeId, native);
    const trace = readFileSync(join(f.dir, 'rpc-trace.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((s) => JSON.parse(s));
    const starts = trace.filter((e) => ['thread/start', 'thread/resume'].includes(e.method));
    assert.equal(starts[0].params.approvalPolicy, 'never');
    assert.equal(starts[0].params.sandbox, 'workspace-write');
    assert.equal(starts[1].method, 'thread/resume');
    assert.equal(starts[1].params.threadId, native);
    assert.equal(starts[1].params.approvalPolicy, 'on-request');
    assert.equal(starts[1].params.sandbox, 'danger-full-access');
    assert.ok(adapter.resumeCommand(session).includes('danger-full-access'));
    await adapter.release(session.id);
    writeFileSync(join(f.dir, 'execution-policy-mismatch'), '1');
    const count = trace.filter((e) => e.method === 'turn/start').length;
    await assert.rejects(adapter.run(run(session)), /未确认/);
    const after = readFileSync(join(f.dir, 'rpc-trace.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((s) => JSON.parse(s));
    assert.equal(
      after.filter((e) => e.method === 'turn/start').length,
      count,
      'no model turn after failed effective-policy verification',
    );
  } finally {
    await adapter.close();
    await f.cleanup();
  }
});

test('Claude guards file boundaries without asking about ordinary tools or edits', async () => {
  const f = fixture();
  const options: any[] = [];
  const runtime: ClaudeQuery = (input) => {
    const opts = input.options!;
    options.push(opts);
    return Object.assign(
      (async function* () {
        yield {
          type: 'system',
          subtype: 'init',
          session_id: 'claude-same',
          permissionMode: opts.permissionMode,
          tools: [],
        } as any;
        yield {
          type: 'result',
          subtype: 'success',
          session_id: 'claude-same',
          is_error: false,
          result: 'ok',
        } as any;
      })(),
      { close() {} },
    );
  };
  const adapter = new ClaudeAdapter(undefined, [], runtime);
  try {
    const session = f.store.create(incoming('').route, 'claude', f.dir);
    session.executionPolicy = policy('quiet', 'unrestricted');
    await adapter.run(run(session));
    assert.equal(options[0].permissionMode, 'bypassPermissions');
    assert.equal(options[0].allowDangerouslySkipPermissions, true);
    assert.deepEqual(options[0].sandbox, { enabled: false });
    assert.equal(options[0].hooks, undefined);
    session.executionPolicy = { version: 1, preset: 'risk', boundary: 'sandbox' };
    const request = run(session);
    const evidence: ApprovalEvidence[] = [];
    request.hooks.ask = async (req) => {
      evidence.push(req.approvalEvidence!);
      return { allow: false };
    };
    await adapter.run(request);
    assert.equal(options[1].permissionMode, 'acceptEdits');
    assert.equal(options[1].sandbox.enabled, true);
    const guard = async (index: number, tool_name: string, path: string, field = 'file_path') => {
      const hook = options[index].hooks.PreToolUse[0].hooks[0];
      const output = await hook({
        hook_event_name: 'PreToolUse',
        tool_name,
        tool_input: { [field]: path },
      });
      return output.hookSpecificOutput?.permissionDecision;
    };
    symlinkSync(join(f.dir, 'missing'), join(f.dir, 'broken'));
    symlinkSync(join(f.dir, '..'), join(f.dir, 'outside-link'));
    writeFileSync(join(f.dir, '.env'), 'example');
    symlinkSync(join(f.dir, '.env'), join(f.dir, 'alias'));
    assert.equal(await guard(1, 'Bash', '.env'), undefined);
    assert.equal(await guard(1, 'Read', 'package.json'), undefined);
    assert.equal(await guard(1, 'Edit', 'token.ts'), undefined);
    assert.equal(await guard(1, 'Write', 'package.json'), 'ask');
    assert.equal(await guard(1, 'MultiEdit', 'vite.config.ts', 'path'), 'ask');
    assert.equal(await guard(1, 'NotebookEdit', '../outside', 'notebook_path'), 'ask');
    const callback = { toolUseID: 'one', signal: request.signal };
    await options[1].canUseTool('Bash', { command: '/bin/pwd' }, callback);
    await options[1].canUseTool(
      'Edit',
      { file_path: 'token.ts' },
      { ...callback, decisionReason: 'interactive' },
    );
    await options[1].canUseTool('Read', { file_path: 'a' }, { ...callback, blockedPath: 'a' });
    await options[1].canUseTool(
      'Bash',
      { command: 'ls', cwd: '/tmp' },
      { ...callback, decisionReason: 'forced by policy' },
    );
    assert.equal(evidence[0]?.cwd, f.dir);
    assert.equal(evidence[0]?.requireHuman, undefined);
    assert.equal(evidence[1]?.requireHuman, undefined);
    assert.ok(evidence[2]?.requireHuman);
    assert.ok(evidence[3]?.requireHuman);
    assert.equal(evidence[3]?.cwd, '/tmp');
    session.executionPolicy = { version: 1, preset: 'quiet', boundary: 'sandbox' };
    await adapter.run(run(session));
    assert.equal(options[2].permissionMode, 'bypassPermissions');
    for (const path of ['.env', 'alias', 'broken', '../outside', 'outside-link/file']) {
      assert.equal(await guard(1, 'Read', path), 'ask', path);
      assert.equal(await guard(2, 'Read', path), 'deny', path);
      assert.equal(await guard(2, 'Write', path), 'deny', path);
    }
    assert.equal(await guard(2, 'Write', 'package.json'), undefined);
    assert.equal(options[1].allowDangerouslySkipPermissions, undefined);
    assert.equal(session.nativeId, 'claude-same');
  } finally {
    await adapter.close();
    await f.cleanup();
  }
});

test('OpenCode version discovery does not apply V1 permission syntax to V2', async () => {
  const f = fixture(),
    command = join(f.dir, 'opencode');
  try {
    writeFileSync(command, '#!/bin/sh\nprintf "opencode v2.2.6\\n"\n', { mode: 0o755 });
    const adapter = new OpenCodeAdapter(command),
      session = f.store.create(incoming('').route, 'opencode', f.dir);
    const caps = await adapter.executionCapabilities(session, AbortSignal.timeout(5000));
    assert.deepEqual(caps.presets, ['inherit']);
    assert.throws(() => validateExecutionPolicy(policy('quiet'), caps), /不支持/);
    writeFileSync(command, '#!/bin/sh\nprintf "1.4.10\\n"\n', { mode: 0o755 });
    assert.ok(
      (await adapter.executionCapabilities(session, AbortSignal.timeout(5000))).presets.includes(
        'quiet',
      ),
    );
    unlinkSync(command);
  } finally {
    await f.cleanup();
  }
});

test('AGY ACP maps bypass and sandbox independently while capability discovery stays unprivileged', async () => {
  const f = fixture(),
    command = join(f.dir, 'agy');
  copyFileSync(new URL('./fixtures/fake-agy.mjs', import.meta.url), command);
  chmodSync(command, 0o755);
  const adapter = new AgyAdapter(command);
  try {
    const session = f.store.create(incoming('').route, 'agy', f.dir);
    session.executionPolicy = policy('quiet', 'unrestricted');
    const caps = await adapter.executionCapabilities(session, AbortSignal.timeout(15000));
    assert.ok(caps.presets.includes('quiet'));
    await adapter.run(run(session));
    const args = readFileSync(join(f.dir, 'acp-args.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((s) => JSON.parse(s));
    assert.ok(
      !args[0].includes('--dangerously-skip-permissions'),
      'discovery cannot inherit task bypass',
    );
    assert.ok(args.at(-1).includes('--dangerously-skip-permissions'));
    assert.ok(args.at(-1).includes('--sandbox=false'));
    assert.ok(adapter.resumeCommand(session).includes('--dangerously-skip-permissions'));
    session.executionPolicy = { version: 1, preset: 'quiet', boundary: 'sandbox' };
    validateExecutionPolicy(session.executionPolicy, caps);
    await adapter.run(run(session));
    const launch = JSON.parse(
      readFileSync(join(f.dir, 'acp-args.jsonl'), 'utf8').trim().split('\n').at(-1)!,
    );
    assert.ok(launch.includes('--sandbox') && launch.includes('--dangerously-skip-permissions'));
    session.executionPolicy = policy('native-auto', 'unrestricted');
    assert.throws(() => adapter.resumeCommand(session), /无法核验/);
    const trace = readFileSync(join(f.dir, 'acp-trace.jsonl'), 'utf8');
    assert.ok(!trace.includes('on-request'), 'Codex policy strings never reach ACP');
  } finally {
    await adapter.close();
    await f.cleanup();
  }
});

test('OpenCode applies V1 permission overrides only to the owned worker and verifies config before sending input', async () => {
  const f = fixture(),
    configurations: any[] = [],
    submitted: unknown[] = [];
  const original = process.env.OPENCODE_CONFIG_CONTENT;
  let mismatch = false;
  const adapter = new OpenCodeAdapter('unused', [], async (cwd, _signal, env) => {
    const configured = JSON.parse(env.OPENCODE_CONFIG_CONTENT!);
    configurations.push(configured);
    return {
      async request(path, _signal, body) {
        if (path === '/path') return { directory: cwd };
        if (path === '/session/ses_saved') return { id: 'ses_saved', directory: cwd };
        if (path === '/config') return { permission: mismatch ? 'ask' : configured.permission };
        if (path.endsWith('/message')) {
          submitted.push(body);
          return { info: { sessionID: 'ses_saved' }, parts: [{ type: 'text', text: 'done' }] };
        }
        if (path.endsWith('/abort')) return true;
        throw Error('Unexpected path ' + path);
      },
      async fetch() {
        return new Response('');
      },
      async close() {},
    };
  });
  try {
    const s = f.store.create(incoming('').route, 'opencode', f.dir);
    s.nativeId = 'ses_saved';
    s.executionPolicy = policy('quiet');
    await adapter.run(run(s));
    assert.equal(configurations[0].permission, 'allow');
    assert.equal(submitted.length, 1);
    assert.equal(s.nativeId, 'ses_saved');
    assert.equal(process.env.OPENCODE_CONFIG_CONTENT, original);
    mismatch = true;
    await assert.rejects(adapter.run(run(s)), /未确认/);
    assert.equal(submitted.length, 1, 'effective config mismatch stops before model prompt');
    mismatch = false;
    delete process.env.OPENCODE_CONFIG_CONTENT;
    const ask = {
      '*': 'ask',
      read: 'allow',
      glob: 'allow',
      grep: 'allow',
      list: 'allow',
      'mcp__tab_ai_tasks__*': 'allow',
    };
    const risk = { ...ask, edit: 'ask', write: 'ask', bash: 'ask' };
    for (const preset of ['ask', 'risk'] as const) {
      s.executionPolicy = policy(preset);
      await adapter.run(run(s));
      assert.deepEqual(configurations.at(-1).permission, preset === 'risk' ? risk : ask);
    }
    process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
      permission: { read: 'deny', glob: 'ask', bash: 'deny' },
      extra: 'keep',
    });
    await adapter.run(run(s));
    assert.deepEqual(configurations.at(-1), {
      permission: { ...risk, read: 'deny', glob: 'ask', bash: 'deny' },
      extra: 'keep',
    });
    process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({
      permission: { bash: { '*': 'allow', 'git push *': 'deny' } },
    });
    await adapter.run(run(s));
    assert.deepEqual(configurations.at(-1).permission.bash, { '*': 'ask', 'git push *': 'deny' });
    process.env.OPENCODE_CONFIG_CONTENT = JSON.stringify({ permission: 'allow' });
    await assert.rejects(adapter.run(run(s)), /原生已有权限规则/);
  } finally {
    if (original === undefined) delete process.env.OPENCODE_CONFIG_CONTENT;
    else process.env.OPENCODE_CONFIG_CONTENT = original;
    await adapter.close();
    await f.cleanup();
  }
});

test('Agent relay carries portable intent, records stages, and refuses unsupported target boundaries', async () => {
  const f = fixture();
  Object.assign(f.agent, { executionCapabilities: async () => capabilities });
  (f.manager.reports as any).writer = {
    async generate() {
      return {
        summary: 'Work ready for handoff',
        deliverables: [],
        specifications: [],
        validation: [],
        risks: [],
        remainingWork: ['continue'],
        nextSteps: ['read report'],
        lessons: [],
      };
    },
  };
  try {
    const s = f.store.create(incoming('').route, 'codex', f.dir);
    s.nativeId = 'old-native';
    await f.manager.setExecutionPolicy(
      s.id,
      policy('risk'),
      f.manager.approvalPolicyInfo(s.id).revision,
    );
    const stage = await f.manager.relay.prepare(s.id, { agent: 'claude', key: 'portable' });
    await until(
      () => f.store.reports.get(f.store.stages.get(stage.id)!.inputReportId!)?.state === 'ready',
      5000,
    );
    await f.manager.relay.confirm(s.id, stage.id);
    const active = f.store.get(s.id)!;
    assert.equal(active.agent, 'claude');
    assert.equal(active.executionPolicy?.preset, 'risk');
    assert.equal(nativeApprovalPolicy(active), 'acceptEdits');
    assert.equal(active.approvalPolicy, undefined);
    assert.equal(active.nativeId, undefined, 'relay starts a fresh native context');
    assert.equal(f.store.stages.get(stage.id)?.executionPolicy?.preset, 'risk');
    assert.equal(
      f.agent.inputs.length,
      0,
      'report and activation do not start successor without input',
    );
    Object.assign(f.agent, {
      executionCapabilities: async () => ({ ...capabilities, boundaries: ['inherit'] }),
    });
    await assert.rejects(
      f.manager.relay.prepare(s.id, {
        agent: 'agy',
        key: 'unsupported',
        executionPolicy: policy('quiet', 'unrestricted'),
      }),
      /校验失败/,
    );
    assert.equal(f.store.get(s.id)?.agent, 'claude');
    assert.equal(f.store.get(s.id)?.currentStageId, stage.id);
  } finally {
    await f.cleanup();
  }
});

test('retained Codex native grants keep the verified execution receipt on later turns', async () => {
  const f = fixture(),
    command = join(f.dir, 'codex-scopes');
  copyFileSync(new URL('./fixtures/fake-codex-scopes.mjs', import.meta.url), command);
  chmodSync(command, 0o755);
  const adapter = new CodexAdapter(command),
    states: unknown[] = [];
  try {
    const s = f.store.create(incoming('').route, 'codex', f.dir);
    s.executionPolicy = policy('ask');
    const input = run(s);
    input.hooks.ask = async () => ({ allow: true, scope: 'session' });
    input.hooks.approvalState = (state) => states.push(state);
    await adapter.run(input);
    await adapter.run({ ...input, text: 'other' });
    assert.equal(states.length, 2);
    assert.deepEqual({ ...(states[0] as object), reused: true }, states[1]);
    assert.equal((states[1] as any).policy, 'on-request');
    assert.equal((states[1] as any).reviewer, 'user');
    const trace = readFileSync(join(f.dir, 'scope-trace.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((s) => JSON.parse(s));
    assert.equal(
      trace.filter((e) => e.method === 'initialize').length,
      1,
      'grant holds the same native worker',
    );
  } finally {
    await adapter.close();
    await f.cleanup();
  }
});

for (const agent of ['traecli', 'codex'] as const) {
  test(
    agent +
      ' first prompt queues quiet only for later turns of this session without answering any tool',
    async () => {
      const f = fixture();
      delete f.config.agents.codex.defaultExecutionPolicy;
      f.config.interactionTimeoutMs = 10000;
      const boundary = agent === 'traecli' ? 'workspace' : 'read-only';
      const original = f.manager.createSession(incoming('', 'alice', 'original'), agent, f.dir);
      const seen: string[] = [];
      const answers: unknown[] = [];
      let available = capabilities;
      Object.assign(f.agent, { executionCapabilities: async () => available });
      f.agent.handler = async ({ session, hooks, signal }) => {
        seen.push(nativeApprovalPolicy(session)!);
        hooks.nativeId('active');
        hooks.approvalState?.({
          agent,
          nativeId: 'active',
          policy: nativeApprovalPolicy(session),
          reviewer: 'user',
          sandbox: boundary === 'workspace' ? 'workspaceWrite' : 'readOnly',
          verification: 'native-reported',
        });
        if (seen.length > 1) return;
        for (const [index, command] of ['/bin/pwd', 'rm secret', 'python run.py'].entries()) {
          answers.push(
            await hooks.ask(
              {
                kind: 'approval',
                title: 'test',
                detail: command,
                approvalEvidence: {
                  agent,
                  nativeRequestId: String(index),
                  kind: 'command',
                  command,
                  cwd: f.dir,
                },
              },
              signal,
            ),
          );
        }
      };
      try {
        f.manager.submit(original.id, '开始');
        await until(() => f.manager.interactions().length === 1);
        const request = f.manager.interactions()[0]!;
        assert.equal(request.detail, 'rm secret');
        assert.equal(request.futureTurnChoice?.boundary, boundary);
        assert.deepEqual(answers, [{ allow: true }]);
        assert.equal(request.approvalOffer, undefined);
        const revision = () => f.manager.approvalPolicyInfo(original.id).revision;
        const save = (id: string) =>
          f.manager.setFutureTurnPolicy(id, request.id, 'quiet', revision());
        const other = f.manager.createSession(incoming('', 'alice', 'other'), agent, f.dir);
        await assert.rejects(save(other.id), /已变化/);
        await assert.rejects(save(original.id), /先核验/);
        available = { ...capabilities, presets: ['ask', 'risk'] };
        await f.manager.loadExecutionCapabilities(original.id);
        await assert.rejects(save(original.id), /不支持/);
        available = capabilities;
        await f.manager.loadExecutionCapabilities(original.id);
        const saved = await save(original.id);
        assert.deepEqual(saved.pendingExecutionPolicy, policy('quiet', boundary));
        assert.equal(saved.executionPolicy?.preset, 'risk');
        assert.equal(f.manager.interactions()[0]!.id, request.id);
        assert.equal(f.manager.interactions()[0]!.futureTurnChoice, undefined);
        await assert.rejects(save(original.id), /已变化/);
        f.manager.answer(original.id, request.id, { allow: false });
        await until(() => f.manager.interactions()[0]?.detail === 'python run.py');
        const second = f.manager.interactions()[0]!;
        assert.equal(second.futureTurnChoice, undefined);
        f.manager.answer(original.id, second.id, { allow: false });
        await f.manager.idle();
        await assert.rejects(save(original.id), /已变化/);
        for (const text of ['继续', '再继续']) {
          f.manager.submit(original.id, text);
          await f.manager.idle();
        }
        assert.deepEqual(seen, ['on-request', 'never', 'never']);
        assert.deepEqual(answers, [{ allow: true }, { allow: false }, { allow: false }]);
        assert.deepEqual(f.store.get(original.id)?.executionPolicy, policy('quiet', boundary));
        assert.equal(f.store.get(other.id)?.executionPolicy?.preset, 'risk');
        assert.equal(
          f.manager.createSession(incoming('', 'alice', 'new'), agent, f.dir).executionPolicy
            ?.preset,
          'risk',
        );
        const fresh = await f.manager.resetSession(
          original.id,
          f.manager.resetInfo(original.id).revision,
        );
        assert.notEqual(fresh.id, original.id);
        assert.deepEqual(fresh.executionPolicy, policy('ask', boundary));
      } finally {
        await f.cleanup();
      }
    },
  );
}

test('ignoring the first policy offer keeps risk review and does not prompt again in this session', async () => {
  const f = fixture();
  f.config.interactionTimeoutMs = 10000;
  const create = (thread: string) =>
    f.manager.createSession(incoming('', 'alice', thread), 'traecli', f.dir);
  const original = create('one');
  f.agent.handler = async ({ session, hooks, signal }) => {
    hooks.nativeId(session.id);
    hooks.approvalState?.({
      agent: session.agent,
      nativeId: session.id,
      policy: 'on-request',
      reviewer: 'user',
      sandbox: 'workspaceWrite',
    });
    await hooks.ask(
      {
        kind: 'approval',
        title: 'script',
        detail: 'host script',
        approvalEvidence: {
          agent: session.agent,
          nativeRequestId: 'script',
          kind: 'command',
          cwd: f.dir,
          command: 'python task.py',
        },
      },
      signal,
    );
  };
  try {
    for (const [s, first] of [
      [original, true],
      [original, false],
      [create('two'), true],
    ] as const) {
      f.manager.submit(s.id, 'run');
      await until(() => f.manager.interactions().length === 1);
      const request = f.manager.interactions()[0]!;
      assert.equal(!!request.futureTurnChoice, first);
      f.manager.answer(s.id, request.id, { allow: false });
      await f.manager.idle();
      assert.equal(f.store.get(s.id)?.executionPolicy?.preset, 'risk');
      assert.equal(f.store.get(s.id)?.pendingExecutionPolicy, undefined);
    }
  } finally {
    await f.cleanup();
  }
});

test('native auto review accepts the legacy reviewer name without relaxing policy or sandbox checks', () => {
  for (const agent of ['codex', 'traecli'] as const) {
    const session = { agent, executionPolicy: policy('native-auto', 'workspace') };
    const receipt = {
      approvalPolicy: 'on-request',
      approvalsReviewer: 'guardian_subagent',
      sandbox: { type: 'workspaceWrite' },
    };
    verifyAppServerExecution(session, receipt);
    verifyAppServerExecution(session, { ...receipt, approvalsReviewer: 'auto_review' });
    for (const mismatch of [
      { approvalsReviewer: 'user' },
      { approvalsReviewer: undefined },
      { approvalsReviewer: 'unknown' },
      { approvalPolicy: 'never' },
      { sandbox: { type: 'dangerFullAccess' } },
      { sandbox: undefined },
    ])
      assert.throws(() => verifyAppServerExecution(session, { ...receipt, ...mismatch }), /未确认/);
    assert.throws(
      () =>
        verifyAppServerExecution(
          { ...session, executionPolicy: policy('ask', 'workspace') },
          receipt,
        ),
      /未确认/,
    );
  }
});

test('TRAE auto review retains the original receipt and identifies tool requests that still need a person', async () => {
  const f = fixture();
  const command = join(f.dir, 'trae-scopes.mjs');
  copyFileSync(new URL('./fixtures/fake-codex-scopes.mjs', import.meta.url), command);
  chmodSync(command, 0o755);
  const adapter = new TraecliAdapter(command);
  try {
    const session = f.store.create(incoming('').route, 'traecli', f.dir);
    session.executionPolicy = policy('native-auto');
    writeFileSync(join(f.dir, 'reported-reviewer'), 'guardian_subagent');
    const input = run(session);
    const receipts: string[] = [];
    const labels: string[] = [];
    input.hooks.approvalState = (value) => {
      receipts.push(value.reviewer!);
    };
    input.hooks.ask = async (request) => {
      labels.push(request.approvalContext!.label);
      return { allow: false };
    };
    await adapter.run(input);
    await adapter.run(input);
    assert.deepEqual(receipts, ['guardian_subagent', 'guardian_subagent']);
    assert.equal(labels.length, 2);
    for (const label of labels) assert.match(label, /交给 Agent 审查/);
    const trace = readFileSync(join(f.dir, 'scope-trace.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line));
    const starts = trace.filter((e) => ['thread/start', 'thread/resume'].includes(e.method));
    assert.deepEqual(
      starts.map((e) => e.params.approvalsReviewer),
      ['auto_review', 'auto_review'],
    );
    assert.ok(
      starts.every(
        (e) => e.params.sandbox === undefined && e.params.approvalPolicy === 'on-request',
      ),
    );
  } finally {
    await adapter.close();
    await f.cleanup();
  }
});

test('first approval can queue native review with the verified boundary and counts only subsequent human prompts', async () => {
  const f = fixture(),
    server = createDashboard(f.manager, 'test-token');
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    const session = f.manager.createSession(incoming(''), 'traecli', f.dir);
    f.config.interactionTimeoutMs = 15000;
    let caps: ExecutionCapabilities = { ...capabilities, presets: ['risk'] };
    Object.assign(f.agent, { executionCapabilities: async () => caps });
    const replies: unknown[] = [];
    f.agent.handler = async ({ hooks, session: s, signal, text }) => {
      hooks.nativeId('active');
      hooks.approvalState?.({
        agent: s.agent,
        nativeId: 'active',
        policy: 'on-request',
        reviewer: nativeApprovalReviewer(s) === 'auto_review' ? 'guardian_subagent' : 'user',
        sandbox: 'workspaceWrite',
        verification: 'native-reported',
      });
      if (text === 'no request') return;
      replies.push(
        await hooks.ask(
          {
            kind: 'approval',
            title: 'command',
            detail: 'test',
            approvalEvidence: {
              agent: s.agent,
              nativeRequestId: 'request',
              kind: 'command',
              command: 'python task.py',
              cwd: f.dir,
            },
          },
          signal,
        ),
      );
    };
    const url =
      'http://127.0.0.1:' +
      (server.address() as { port: number }).port +
      '/api/sessions/' +
      session.id +
      '/approval-policy';
    const headers = { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' };
    const read = () =>
      fetch(url + '?refresh=execution', { headers }).then((r) => r.json()) as Promise<any>;
    f.manager.submit(session.id, 'first');
    await until(() => f.manager.interactions().length === 1);
    const request = f.manager.interactions()[0]!;
    const save = async () =>
      fetch(url, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          revision: (await read()).revision,
          futureTurns: { requestId: request.id, preset: 'native-auto' },
        }),
      });
    assert.equal((await save()).ok, false);
    caps = capabilities;
    const response = await save();
    assert.equal(response.status, 200);
    const pending = await read();
    assert.equal(pending.executionPolicy.preset, 'risk');
    assert.equal(pending.nativeReviewPromptCount, undefined);
    assert.deepEqual(pending.pendingExecutionPolicy, policy('native-auto', 'workspace'));
    assert.deepEqual(replies, []);
    assert.equal(f.manager.interactions()[0]?.id, request.id);
    f.manager.answer(session.id, request.id, { allow: false });
    await f.manager.idle();
    assert.equal((await read()).nativeReviewPromptCount, undefined);
    f.manager.submit(session.id, 'no request');
    await f.manager.idle();
    assert.equal((await read()).nativeReviewPromptCount, 0);
    f.manager.submit(session.id, 'manual fallback');
    await until(() => f.manager.interactions().length === 1);
    const info = await read();
    assert.equal(info.nativeReviewPromptCount, 1);
    assert.equal(info.promptCounts[0].count, 2);
    assert.equal(info.nativeState.reviewer, 'guardian_subagent');
    assert.deepEqual(info.executionPolicy, policy('native-auto', 'workspace'));
    f.manager.answer(session.id, f.manager.interactions()[0]!.id, { allow: false });
    await f.manager.idle();
    assert.deepEqual(replies, [{ allow: false }, { allow: false }]);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    await f.cleanup();
  }
});
