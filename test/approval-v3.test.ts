import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { createDashboard } from '../src/web/server.js';
import { ApprovalService } from '../src/core/approval-service.js';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdirSync, symlinkSync, linkSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, incoming, until } from './helpers.js';
import { approvalEvidence } from '../src/agents/approval-evidence.js';
import { assessApproval } from '../src/core/approval-risk.js';
import { requestTurnPermissions } from '../src/agents/turn-permissions.js';
import {
  isolatedTestsSchema,
  testSnapshot,
  executeIsolatedTests,
} from '../src/core/isolated-tests.js';
import { validateExecutionPolicy } from '../src/core/execution-policy.js';

const read = (filename: string, id: string, extra: Record<string, unknown> = {}) => ({
  kind: 'approval' as const,
  title: 'Read',
  detail: filename,
  approvalEvidence: approvalEvidence('codex', id, 'read', { file_path: filename, ...extra }),
});

test('a bound offer cannot be forged, silently extended to another directory, or reused after the turn', async () => {
  const f = fixture();
  try {
    mkdirSync(join(f.dir, 'src'));
    for (const name of ['src/a', 'src/b', 'c']) writeFileSync(join(f.dir, name), 'data');
    f.agent.handler = async ({ hooks, signal }) => {
      for (const name of ['src/a', 'src/b', 'c'])
        await hooks.ask(read(join(f.dir, name), name), signal);
    };
    await f.manager.receive(incoming('go'));
    await until(() => f.manager.interactions().length === 1);
    const r = f.manager.interactions()[0]!;
    assert.throws(
      () => f.manager.answer(r.sessionId, r.id, { allow: true, scope: 'class', offerId: 'other' }),
      /失效/,
    );
    f.manager.answer(r.sessionId, r.id, {
      allow: true,
      scope: 'class',
      offerId: r.approvalOffer!.id,
    });
    await until(() => f.manager.interactions().some((q) => q.detail.endsWith('/c')));
    assert.equal(f.manager.approvalPolicyInfo(r.sessionId).grants.length, 1);
    const next = f.manager.interactions()[0]!;
    assert.match(next.approvalSummary!.caution!, /与已有授权不同/);
    assert.equal(r.approvalRuleCount, 1);
    assert.equal(next.approvalRuleCount, 2);
    assert.deepEqual(f.store.approvals.promptCounts(r.sessionId), [
      { rule: 'workspace-read', count: 2 },
    ]);
    f.manager.answer(next.sessionId, next.id, { allow: false });
    await f.manager.idle();
    assert.equal(f.manager.approvalPolicyInfo(r.sessionId).grants.length, 0);
    assert.equal(
      f.store.approvals.records(r.sessionId).filter((x) => x.decision?.source === 'grant').length,
      1,
    );
  } finally {
    await f.cleanup();
  }
});

test('pause blocks rules immediately, survives stale settings and does not approve pending requests', async () => {
  const f = fixture();
  try {
    const s = f.store.create(incoming('').route, 'codex', f.dir);
    s.approvalControl = { mode: 'risk-based', revision: 1 };
    f.store.save(s);
    writeFileSync(join(f.dir, 'file'), 'x');
    f.agent.handler = async ({ hooks, signal }) => {
      await hooks.ask(read(join(f.dir, '.env'), 'first'), signal);
      await hooks.ask(read(join(f.dir, 'file'), 'second'), signal);
    };
    await f.manager.receive(incoming('go'));
    await until(() => f.manager.interactions().length === 1);
    const info = f.manager.approvalPolicyInfo(s.id);
    const a = f.manager.controlApprovals(s.id, info.revision, info.automation.epoch, 'pause');
    assert.equal(a.automation.paused, true);
    assert.throws(() =>
      f.manager.controlApprovals(s.id, info.revision, info.automation.epoch, 'resume'),
    );
    f.manager.answer(s.id, f.manager.interactions()[0]!.id, { allow: false });
    await until(() => f.manager.interactions().length === 1);
    const next = f.manager.interactions()[0]!;
    assert.equal(next.approvalOffer, undefined);
    await f.manager.setApprovalPolicy(
      s.id,
      'on-request',
      f.manager.approvalPolicyInfo(s.id).revision,
      true,
    );
    assert.equal(f.manager.approvalPolicyInfo(s.id).frameworkMode, 'risk-based');
    assert.equal(f.manager.interactions().length, 1);
    f.manager.answer(s.id, next.id, { allow: false });
    await f.manager.idle();
  } finally {
    await f.cleanup();
  }
});

test('ordinary concurrent prompts share one reminder, urgent ones stay separate and each decision remains independent', async () => {
  const f = fixture();
  try {
    f.config.interactionTimeoutMs = 60000;
    f.config.approvalBatchMs = 70;
    for (const name of ['a', 'b', 'c']) writeFileSync(join(f.dir, name), 'x');
    f.agent.handler = async ({ hooks, signal }) => {
      await Promise.all(
        ['a', 'b', 'c', '.env'].map((n) => hooks.ask(read(join(f.dir, n), n), signal)),
      );
    };
    await f.manager.receive(incoming('go'));
    await until(() => f.channel.sent.some((x) => x.text.includes('3 项待审批')));
    const pending = f.manager.interactions();
    assert.equal(pending.length, 4);
    assert.deepEqual(f.store.approvals.promptCounts(pending[0]!.sessionId), [
      { rule: 'workspace-read', count: 3 },
      { rule: 'protected-data', count: 1 },
    ]);
    const summaries = f.channel.sent.filter((x) => x.text.includes('/tab approve'));
    assert.equal(summaries.length, 2);
    await until(() => f.store.approvals.metrics(pending[0]!.sessionId).notices.length === 2);
    assert.equal(
      f.store.approvals.metrics(pending[0]!.sessionId).notices.find((n) => n.kind === 'digest')
        ?.requests,
      3,
    );
    assert.ok(
      summaries[0]!.text.includes(pending.find((x) => x.approvalRisk?.level === 'high')!.id),
    );
    for (const r of pending) f.manager.answer(r.sessionId, r.id, { allow: false });
    await f.manager.idle();
    assert.equal(
      f.store.approvals.records(pending[0]!.sessionId).filter((x) => x.decision).length,
      4,
    );
  } finally {
    await f.cleanup();
  }
});

test('one turn permission card applies all or none of the original targets, reject stale turns and never persist', async () => {
  const payload = {
    threadId: 't',
    turnId: 'u',
    itemId: 'i',
    cwd: '/work',
    permissions: {
      network: { enabled: true },
      fileSystem: { read: ['/work/a'], write: ['/work/b'] },
    },
  };
  for (const agent of ['codex', 'traecli'] as const) {
    let calls = 0;
    let allow = true;
    const hooks: Parameters<typeof requestTurnPermissions>[5] = {
      activity() {},
      nativeId() {},
      text() {},
      async ask(r) {
        calls++;
        assert.equal(r.title, '申请本轮权限（共 3 项）');
        assert.match(
          r.approvalSummary!.facts[1]!.value,
          /1. 读取 \/work\/a\n2. 写入 \/work\/b\n3. 通用网络访问/,
        );
        assert.ok(r.approvalEvidence?.requireHuman);
        return { allow };
      },
    };
    const request = (p: unknown) =>
      requestTurnPermissions(agent, p, '1', 't', 'u', hooks, new AbortController().signal);
    const { response, ids } = await request(payload);
    assert.deepEqual(ids, [JSON.stringify(['turn-permissions', '1', 'all'])]);
    assert.deepEqual(response, { scope: 'turn', permissions: payload.permissions });
    allow = false;
    assert.deepEqual((await request(payload)).response.permissions, {});
    assert.deepEqual(await request({ ...payload, permissions: {} }), {
      response: { permissions: {}, scope: 'turn' },
      ids: [],
    });
    assert.equal(calls, 2);
    for (const p of [
      { ...payload, turnId: 'old' },
      { ...payload, permissions: { network: { future: true } } },
      { ...payload, permissions: { fileSystem: { read: ['/'] } } },
    ]) {
      await assert.rejects(
        requestTurnPermissions(agent, p, '1', 't', 'u', hooks, new AbortController().signal),
      );
    }
  }
});

test('paths must be real regular files and a moved target cannot be approved from an old snapshot', async () => {
  const f = fixture();
  try {
    const s = f.store.create(incoming('').route, 'codex', f.dir);
    writeFileSync(join(f.dir, 'source'), 'data');
    linkSync(join(f.dir, 'source'), join(f.dir, 'linked'));
    symlinkSync(join(f.dir, 'missing'), join(f.dir, 'dangling'));
    for (const name of ['not-found', 'linked', 'dangling', '.env', 'auth.json']) {
      const risk = assessApproval(s, read(join(f.dir, name), name).approvalEvidence);
      assert.equal(risk.automatic, false);
      assert.equal(risk.scope, undefined);
    }
    const path = join(f.dir, 'fresh');
    writeFileSync(path, 'first');
    f.agent.handler = async ({ hooks, signal }) => {
      await hooks.ask(read(path, '1'), signal);
    };
    await f.manager.receive(incoming('go'));
    await until(() => f.manager.interactions().length === 1);
    const r = f.manager.interactions()[0]!;
    writeFileSync(path, 'changed');
    assert.throws(() => f.manager.answer(s.id, r.id, { allow: true }), /变化/);
    f.manager.answer(s.id, r.id, { allow: false });
    await f.manager.idle();
  } finally {
    await f.cleanup();
  }
});

test('unsupported preset and sandbox combination fails even when individual choices exist', () => {
  assert.throws(() =>
    validateExecutionPolicy(
      { version: 1, preset: 'quiet', boundary: 'sandbox' },
      {
        presets: ['quiet'],
        boundaries: ['sandbox'],
        unsupported: [{ preset: 'quiet', boundary: 'sandbox' }],
        source: 'test',
        detail: '',
      },
    ),
  );
});

test('isolated test manifest rejects unlisted targets and never snapshots unrelated files', async () => {
  const f = fixture();
  try {
    const config = isolatedTestsSchema.parse({
      workspace: f.dir,
      image: 'sha256:' + '1'.repeat(64),
      files: ['test_sample.py'],
    });
    writeFileSync(join(f.dir, 'test_sample.py'), 'def test_one(): pass');
    writeFileSync(join(f.dir, 'other.py'), 'def test_other(): pass');
    await assert.rejects(testSnapshot(config, { target: 'other.py' }, f.dir), /清单/);
    if (process.platform === 'linux') {
      const data = await testSnapshot(config, {}, f.dir);
      assert.deepEqual(Object.keys(JSON.parse(data.snapshot).files), ['test_sample.py']);
    } else {
      await assert.rejects(testSnapshot(config, {}, f.dir), /Linux/);
    }
    assert.equal(
      isolatedTestsSchema.safeParse({ ...config, files: ['../escape.py'] }).success,
      false,
    );
  } finally {
    await f.cleanup();
  }
});

test(
  'opt-in Docker smoke test uses an offline disposable copy and a non-root process',
  { skip: !process.env.TAB_AI_TEST_IMAGE_ID },
  async () => {
    const f = fixture();
    try {
      const config = isolatedTestsSchema.parse({
        workspace: f.dir,
        image: process.env.TAB_AI_TEST_IMAGE_ID,
        files: ['test_sample.py'],
        framework: 'unittest',
      });
      writeFileSync(
        join(f.dir, 'test_sample.py'),
        `import unittest, os, socket, pathlib
class Sample(unittest.TestCase):
 def test_isolation(self):
  assert os.getuid()!=0
  assert not pathlib.Path('/var/run/docker.sock').exists()
  assert all(n=='lo' for i,n in socket.if_nameindex())
  pathlib.Path('copy_only').write_text('local')
`,
      );
      const data = await testSnapshot(config, {}, f.dir);
      const r = await executeIsolatedTests(config, data.snapshot, AbortSignal.timeout(15000));
      assert.equal(r.exitCode, 0, r.output);
      assert.match(r.output, /Ran 1 test/);
      assert.equal((await import('node:fs')).existsSync(join(f.dir, 'copy_only')), false);
    } finally {
      await f.cleanup();
    }
  },
);

test('grant controls require authentication and a fresh epoch, preserve pending prompts and report counters', async () => {
  const f = fixture(),
    server = createDashboard(f.manager, 'test-token');
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    f.config.interactionTimeoutMs = 30000;
    f.config.approvalBatchMs = 0;
    mkdirSync(join(f.dir, 'src'));
    for (const name of ['src/a', 'b']) writeFileSync(join(f.dir, name), 'data');
    f.agent.handler = async ({ hooks, signal }) => {
      await Promise.all(['src/a', 'b'].map((n) => hooks.ask(read(join(f.dir, n), n), signal)));
    };
    await f.manager.receive(incoming('go'));
    await until(() => f.manager.interactions().length === 2);
    const [first, second] = f.manager.interactions();
    const url =
      'http://127.0.0.1:' +
      (server.address() as { port: number }).port +
      '/api/sessions/' +
      first!.sessionId +
      '/';
    const headers = { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' };
    const list = async () =>
      (await (await fetch(url + 'approval-grants', { headers })).json()) as any;
    const post = (path: string, info: any) =>
      fetch(url + path, {
        headers,
        method: 'POST',
        body: JSON.stringify({ revision: info.revision, epoch: info.automation.epoch }),
      });
    assert.equal((await fetch(url + 'approval-grants')).ok, false);
    f.manager.answer(first!.sessionId, first!.id, {
      allow: true,
      scope: 'class',
      offerId: first!.approvalOffer!.id,
    });
    const info = await list();
    assert.equal(info.items.length, 1);
    assert.equal((await post('approval-grants/' + info.items[0].id + '/revoke', info)).status, 200);
    assert.equal((await list()).items.length, 0);
    assert.equal((await post('approval-automation/pause', info)).ok, false);
    assert.equal((await post('approval-automation/pause', await list())).status, 200);
    assert.equal((await list()).automation.paused, true);
    assert.equal((await post('approval-automation/resume', await list())).status, 200);
    assert.equal(f.manager.interactions()[0]!.approvalOffer, undefined);
    assert.throws(
      () =>
        f.manager.answer(second!.sessionId, second!.id, {
          allow: true,
          scope: 'class',
          offerId: second!.approvalOffer!.id,
        }),
      /失效/,
    );
    f.manager.answer(second!.sessionId, second!.id, { allow: false });
    await f.manager.idle();
    const audit = (await (await fetch(url + 'approval-audit', { headers })).json()) as any;
    assert.equal(audit.metrics.human, 2);
    assert.equal(
      audit.metrics.humanWaitMs,
      Math.max(...audit.items.map((r: any) => r.decidedAt)) -
        Math.min(...audit.items.map((r: any) => r.at)),
    );
    assert.equal(audit.metrics.reused, 0);
    assert.equal(audit.metrics.waiting, 0);
    assert.ok(audit.items.every((item: any) => item.decidedAt >= item.at));
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    await f.cleanup();
  }
});

test('a read grant requires the same session, stage, network boundary and permissions', async () => {
  const f = fixture();
  try {
    const session = f.store.create(incoming('').route, 'codex', f.dir);
    session.nativeApprovalState = {
      agent: 'codex',
      sandbox: 'workspaceWrite',
      networkAccess: false,
      at: Date.now(),
    };
    const file = join(f.dir, 'document.txt');
    writeFileSync(file, 'example');
    const service = new ApprovalService(f.store);
    const request = (id: string, extra = {}) => {
      const item = {
        ...read(file, id, extra),
        id,
        sessionId: session.id,
        createdAt: Date.now(),
        approvalRunId: 'run',
      };
      const { risk, boundary } = service.inspect(session, item);
      return { ...item, approvalRisk: risk, approvalBoundary: boundary };
    };
    const first = request('first');
    assert.equal(service.automatic(session, first), undefined);
    const { scope, category } = first.approvalRisk;
    assert.ok(scope && category);
    f.store.approvals.grant(
      session.id,
      first.approvalBoundary,
      category,
      first.id,
      first.approvalRunId,
      scope,
    );
    const next = request('next');
    assert.equal(service.automatic(session, next)?.source, 'grant');
    assert.equal(service.automatic(session, { ...next, sessionId: 'different' }), undefined);
    assert.equal(service.automatic({ ...session, currentStageId: 'next-stage' }, next), undefined);
    const network = { ...session.nativeApprovalState, networkAccess: true };
    assert.equal(service.automatic({ ...session, nativeApprovalState: network }, next), undefined);
    const expanded = request('network', { additionalPermissions: { network: { enabled: true } } });
    assert.equal(service.automatic(session, expanded), undefined);
    f.store.approvals.revoke(session.id);
    assert.equal(service.automatic(session, request('revoked')), undefined);
  } finally {
    await f.cleanup();
  }
});

test('a cached native match cannot authorize an unknown OpenCode operation', async () => {
  const f = fixture();
  try {
    const session = f.store.create(incoming('').route, 'opencode', f.dir);
    const service = new ApprovalService(f.store);
    const request = {
      id: 'cached',
      sessionId: session.id,
      createdAt: Date.now(),
      approvalRunId: 'run',
      kind: 'approval' as const,
      title: 'Unknown tool',
      detail: '',
      approvalEvidence: {
        ...approvalEvidence('opencode', 'cached', 'unknown', {}),
        nativeGrantMatched: true,
      },
    };
    const { risk, boundary } = service.inspect(session, request);
    assert.equal(
      service.automatic(session, { ...request, approvalRisk: risk, approvalBoundary: boundary }),
      undefined,
    );
  } finally {
    await f.cleanup();
  }
});

test('shadow rollout records eligible requests without extending a single decision', async () => {
  const f = fixture();
  try {
    const s = f.store.create(incoming('').route, 'codex', f.dir);
    const path = join(f.dir, 'file');
    writeFileSync(path, 'x');
    const service = new ApprovalService(f.store, { percent: 0 });
    const request = {
      ...read(path, 'shadow'),
      id: 'example',
      sessionId: s.id,
      createdAt: Date.now(),
      approvalRunId: 'run',
    };
    const { risk, boundary } = service.inspect(s, request);
    assert.ok(risk.scope);
    assert.equal(f.store.approvals.metrics(s.id)?.shadowCandidates, 1);
    const first = f.store.approvals.grant(
      s.id,
      boundary,
      risk.category!,
      request.id,
      'run',
      risk.scope,
    );
    assert.equal(
      f.store.approvals.grant(s.id, boundary, risk.category!, 'concurrent', 'run', risk.scope),
      first,
    );
    assert.equal(f.store.approvals.list(s.id, boundary).length, 1);
    const pending = { ...request, approvalRisk: risk, approvalBoundary: boundary };
    assert.equal(service.automatic(s, pending), undefined);
    assert.equal(
      new ApprovalService(f.store, { percent: 100, agents: ['agy'] }).automatic(s, pending),
      undefined,
    );
    assert.equal(
      new ApprovalService(f.store, { percent: 100, categories: ['workspace-edit'] }).automatic(
        s,
        pending,
      ),
      undefined,
    );
    assert.equal(
      new ApprovalService(f.store, { percent: 100, categories: ['workspace-read'] }).automatic(
        s,
        pending,
      )?.source,
      'grant',
    );
  } finally {
    await f.cleanup();
  }
});

test(
  'task tool executes only after consent and reuses a bounded grant on the next invocation',
  { skip: !process.env.TAB_AI_TEST_IMAGE_ID },
  async () => {
    const f = fixture();
    try {
      f.config.turnTimeoutMs = 30000;
      f.config.interactionTimeoutMs = 15000;
      f.config.approvalBatchMs = 0;
      f.config.isolatedTests = isolatedTestsSchema.parse({
        workspace: f.dir,
        image: process.env.TAB_AI_TEST_IMAGE_ID,
        files: ['test_sample.py'],
        framework: 'unittest',
      });
      writeFileSync(
        join(f.dir, 'test_sample.py'),
        'import unittest\nclass Example(unittest.TestCase):\n def test_one(self): self.assertTrue(True)\n',
      );
      const results: unknown[] = [];
      f.agent.handler = async (run) => {
        const client = new Client({ name: 'test', version: '1' });
        const bridge = run.taskBridge!;
        try {
          await client.connect(
            new StreamableHTTPClientTransport(new URL(bridge.url), {
              requestInit: { headers: { Authorization: 'Bearer ' + bridge.token } },
            }),
          );
          for (const args of [{}, { target: 'test_sample.py', verbose: true }]) {
            results.push(await client.callTool({ name: 'task_test_isolated', arguments: args }));
          }
        } finally {
          await client.close();
        }
      };
      await f.manager.receive(incoming('go'));
      await until(() => f.manager.interactions().length === 1);
      const prompt = f.manager.interactions()[0]!;
      assert.equal(prompt.approvalRisk?.rule, 'isolated-test');
      assert.equal(results.length, 0);
      f.manager.answer(prompt.sessionId, prompt.id, {
        allow: true,
        scope: 'class',
        offerId: prompt.approvalOffer!.id,
      });
      await f.manager.idle();
      assert.equal(results.length, 2);
      for (const r of results) assert.match(JSON.stringify(r), /Ran 1 test/);
      assert.equal(f.store.approvals.metrics(prompt.sessionId).reused, 1);
      assert.equal(f.manager.approvalPolicyInfo(prompt.sessionId).grants.length, 0);
    } finally {
      await f.cleanup();
    }
  },
);

test('Pi denies implicit read access to protected files using the same path policy as other agents', async () => {
  const { PiRunExtension } = await import('../src/agents/pi-extension.js');
  const extension = new PiRunExtension();
  const module = await import(
    'data:text/javascript;base64,' + Buffer.from(extension.source()).toString('base64')
  );
  const f = fixture();
  try {
    let command: any, call: any;
    module.default({
      registerCommand: (_: string, c: any) => {
        command = c;
      },
      on: (_: string, c: any) => {
        call = c;
      },
      getActiveTools: () => [],
    });
    const ctx = {
      cwd: f.dir,
      ui: { notify: () => {}, input: async () => undefined },
      sessionManager: { getSessionFile: () => '' },
    };
    await command.handler('', ctx);
    for (const path of ['a.txt', 'id_rsa', 'AGENTS.md', '.envrc', 'package.json', 'mcp.json']) {
      writeFileSync(join(f.dir, path), 'example');
      const result = await call({ input: { path }, toolName: 'read', toolCallId: path }, ctx);
      assert.equal(!!result?.block, !['a.txt', 'AGENTS.md', 'package.json'].includes(path), path);
    }
  } finally {
    await f.cleanup();
  }
});

test('unverified environments and mixed inputs cannot borrow an ordinary file scope', async () => {
  const f = fixture();
  try {
    const s = f.store.create(incoming('').route, 'codex', f.dir);
    const file = join(f.dir, 'a.txt');
    writeFileSync(file, 'ordinary');
    for (const extra of [
      { permissions: { network: true } },
      { environmentId: 'different' },
      { path: join(f.dir, 'other') },
      { locations: 'unknown' },
      { script: 'unknown' },
      { cwd: 'relative' },
    ]) {
      const risk = assessApproval(
        s,
        approvalEvidence('codex', 'read', 'read', { file_path: file, ...extra }),
      );
      assert.equal(risk.automatic, false);
      assert.equal(risk.scope, undefined);
    }
  } finally {
    await f.cleanup();
  }
});

test('literal reads require a bounded single file, immutable scope and no shell or mixed permissions', async () => {
  const f = fixture();
  try {
    const session = f.store.create(incoming('').route, 'codex', f.dir);
    const path = join(f.dir, 'notes.txt');
    writeFileSync(path, 'ok');
    writeFileSync(join(f.dir, 'big.txt'), 'a'.repeat(65537));
    writeFileSync(join(f.dir, 'api-token.txt'), 'test');
    writeFileSync(join(f.dir, 'hook'), 'test', { mode: 0o755 });
    symlinkSync(path, join(f.dir, 'link'));
    const risk = (command: string, extra: Record<string, unknown> = {}) =>
      assessApproval(
        session,
        approvalEvidence('codex', 'n', 'command', { command, cwd: f.dir, ...extra }),
      );
    for (const command of [
      '/bin/cat notes.txt',
      '/usr/bin/head -n 12 notes.txt',
      '/usr/bin/tail -n 200 ./notes.txt',
      '/usr/bin/wc -l ' + path,
    ]) {
      assert.equal(risk(command).automatic, true, command);
      assert.equal(risk(command).rule, 'literal-file-read');
    }
    for (const command of [
      'cat notes.txt',
      '/bin/cat notes.txt notes.txt',
      '/usr/bin/head -n 201 notes.txt',
    ]) {
      assert.equal(risk(command).rule, 'workspace-read-command');
      assert.equal(risk(command).automatic, true);
    }
    for (const command of [
      '/bin/cat link',
      '/bin/cat big.txt',
      '/bin/cat .env',
      '/bin/cat api-token.txt',
      '/bin/cat /etc/passwd',
      '/bin/cat ../notes.txt',
      '/bin/cat notes.txt | bash',
      '/bin/cat $(pwd)/notes.txt',
      '/bin/cat notes.txt; touch p',
      '/bin/cat notes.txt\n',
      '/bin/cat notes.txt > x',
      '/bin/cat -',
      '/bin/cat *',
      '/usr/bin/tail -f notes.txt',
      '/usr/bin/wc -l /dev/zero',
      '/bin/cat missing',
    ]) {
      const result = risk(command);
      assert.equal(result.automatic, false, command);
      assert.equal(result.scope, undefined, command);
    }
    for (const extra of [
      { args: ['.env'] },
      { env: { X: 'x' } },
      { network: true },
      { permissions: {} },
      { additionalPermissions: {} },
      { environmentId: 'host' },
      { kind: 'humanCommand' },
      { futureAction: true },
    ]) {
      for (const command of ['/bin/cat notes.txt', '/bin/pwd']) {
        assert.equal(risk(command, extra).automatic, false);
        assert.equal(risk(command, extra).scope, undefined);
      }
    }
    const before = risk('/bin/cat notes.txt');
    writeFileSync(path, 'changed content');
    assert.notEqual(before.scope?.key, risk('/bin/cat notes.txt').scope?.key);
    assert.equal(
      assessApproval(
        session,
        approvalEvidence('codex', 'edit', 'edit', { file_path: join(f.dir, 'hook') }),
      ).automatic,
      false,
    );
    for (const extra of [
      { shell: 'x' },
      { movePath: '/tmp/x' },
      { network_access: true },
      { files: ['/tmp/hidden'] },
    ])
      assert.equal(
        assessApproval(
          session,
          approvalEvidence('codex', 'edit', 'edit', { file_path: path, ...extra }),
        ).automatic,
        false,
      );
  } finally {
    await f.cleanup();
  }
});
