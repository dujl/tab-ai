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
import { validateExecutionPolicy } from '../src/core/execution-policy.js';

const read = (filename: string, id: string, extra: Record<string, unknown> = {}) => ({
  kind: 'approval' as const,
  title: 'Read',
  detail: filename,
  approvalEvidence: approvalEvidence('codex', id, 'read', { file_path: filename, ...extra }),
});

test('turn permission subsets preserve original targets, reject stale turns and never persist', async () => {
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
  const hooks = {
    ask: async (r: any) => ({ allow: r.approvalSummary.operation.includes('读取') }),
  } as any;
  for (const agent of ['codex', 'traecli'] as const) {
    const { response, ids } = await requestTurnPermissions(
      agent,
      payload,
      '1',
      't',
      'u',
      hooks,
      new AbortController().signal,
    );
    assert.equal(ids.length, 3);
    assert.deepEqual(response, {
      scope: 'turn',
      permissions: { fileSystem: { read: ['/work/a'] } },
    });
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
    for (const name of ['not-found', 'linked', 'dangling', 'AGENTS.md', 'package.json']) {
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
      assert.equal(!!result?.block, path !== 'a.txt', path);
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
      '/bin/cat notes.txt notes.txt',
      '/bin/cat -',
      '/bin/cat *',
      '/usr/bin/head -n 201 notes.txt',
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
