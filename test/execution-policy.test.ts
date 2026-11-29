import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, copyFileSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import {
  executionPolicySchema,
  executionNativePolicy,
  executionSandbox,
  validateExecutionPolicy,
  type ExecutionCapabilities,
} from '../src/core/execution-policy.js';
import { nativeApprovalPolicy, nativeApprovalReviewer } from '../src/core/approval-policy.js';
import { approvalControlMode } from '../src/core/approval-control.js';
import { CodexAdapter } from '../src/agents/codex.js';
import { ClaudeAdapter, type ClaudeQuery } from '../src/agents/claude.js';
import { AgyAdapter } from '../src/agents/agy.js';
import { until } from './helpers.js';
import { OpenCodeAdapter } from '../src/agents/opencode.js';
import { createDashboard } from '../src/web/server.js';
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
  boundary: 'inherit' | 'workspace' | 'unrestricted' = 'inherit',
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

test('Claude bypass opts in explicitly, keeps sandbox separate and never installs framework ask hooks', async () => {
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
    session.executionPolicy = policy('risk');
    await adapter.run(run(session));
    assert.equal(options[1].permissionMode, 'default');
    assert.ok(options[1].hooks.PreToolUse);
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
  } finally {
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
    assert.equal(nativeApprovalPolicy(active), 'default');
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
    assert.deepEqual(states[0], states[1]);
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
