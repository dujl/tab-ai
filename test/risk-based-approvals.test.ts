import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { writeFileSync, symlinkSync, copyFileSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { assessApproval, type ApprovalEvidence } from '../src/core/approval-risk.js';
import { nativeApprovalPolicy, nativeApprovalReviewer } from '../src/core/approval-policy.js';
import { createDashboard } from '../src/web/server.js';
import { fixture, incoming, until } from './helpers.js';
import { Store } from '../src/core/store.js';
import type { AgentRun, Interaction } from '../src/core/types.js';
import { approvalEvidence } from '../src/agents/approval-evidence.js';

function command(run: AgentRun, text = '/bin/pwd') {
  return {
    kind: 'approval' as const,
    title: 'Command',
    detail: text,
    approvalEvidence: {
      agent: run.session.agent,
      nativeRequestId: randomUUID(),
      kind: 'command' as const,
      command: text,
      cwd: run.session.workspace,
    },
    approvalOptions: [
      { id: 'allow' as const, label: 'Allow' },
      { id: 'deny' as const, label: 'Deny' },
    ],
  };
}
function read(run: AgentRun, path: string) {
  return {
    ...command(run),
    title: 'Read',
    detail: path,
    approvalEvidence: {
      agent: run.session.agent,
      nativeRequestId: randomUUID(),
      kind: 'read' as const,
      paths: [path],
    },
  };
}

test('risk classification uses raw actions, real paths and effect boundaries', async () => {
  const f = fixture();
  try {
    const s = f.store.create(incoming('').route, 'codex', f.dir);
    writeFileSync(join(f.dir, 'a.txt'), 'ordinary');
    const base: ApprovalEvidence = {
      agent: 'codex',
      nativeRequestId: 'native-1',
      kind: 'command',
      cwd: f.dir,
      command: '/bin/pwd',
    };
    assert.equal(assessApproval(s, base).level, 'low');
    for (const text of [
      '/bin/pwd; /bin/rm -rf /tmp/x',
      '$(/bin/pwd)',
      'PATH=./bin /bin/pwd',
      'python3 -c "print(1)"',
      'UV_CACHE_DIR=.cache uv run --no-sync pytest',
      'psql -c "SELECT dangerous_function()"',
      '/bin/pwd > output',
      '/bin/pwd "unterminated',
    ]) {
      assert.equal(assessApproval(s, { ...base, command: text }).automatic, false, text);
    }
    assert.equal(
      assessApproval(s, {
        ...base,
        kind: 'read',
        command: undefined,
        cwd: undefined,
        paths: [join(f.dir, 'a.txt')],
      }).automatic,
      true,
    );
    assert.equal(
      assessApproval(s, {
        ...base,
        kind: 'edit',
        command: undefined,
        paths: [join(f.dir, 'a.txt')],
        input: { changes: { [join(f.dir, 'a.txt')]: { kind: 'update' } } },
      }).level,
      'medium',
    );
    for (const path of [
      '.env',
      'auth.json',
      'id_rsa',
      'key.pem',
      '.github/workflows/ci.yml',
      '../foreign.txt',
    ]) {
      const r = assessApproval(s, {
        ...base,
        kind: 'edit',
        command: undefined,
        paths: [join(f.dir, path)],
      });
      assert.equal(r.automatic, false, path);
      assert.equal(r.level, 'high', path);
    }
    symlinkSync('/tmp', join(f.dir, 'escape'));
    assert.equal(
      assessApproval(s, {
        ...base,
        kind: 'edit',
        command: undefined,
        paths: [join(f.dir, 'escape', 'x.txt')],
      }).level,
      'high',
    );
    assert.equal(assessApproval(s, { ...base, cwd: undefined }).automatic, false);
    assert.equal(assessApproval(s, { ...base, extraPermissions: true }).automatic, false);
    assert.equal(assessApproval(s, { ...base, kind: 'network' }).level, 'high');
    assert.equal(
      assessApproval(s, {
        ...base,
        kind: 'edit',
        command: undefined,
        paths: [join(f.dir, 'a.txt')],
        deletes: true,
      }).level,
      'high',
    );
    assert.equal(assessApproval(s, { ...base, agent: 'agy' }).automatic, false);
  } finally {
    await f.cleanup();
  }
});

test('AGY structured project edits stay automatic when they include a description', async () => {
  const f = fixture();
  f.config.defaultAgent = 'agy';
  try {
    const s = f.store.create(incoming('').route, 'agy', f.dir);
    const input = {
      Content: 'ordinary project file',
      Overwrite: true,
      file_path: join(f.dir, 'config.yaml'),
      description: 'File config.yaml',
      permission: 'edit',
    };
    const e = approvalEvidence('agy', 'edit-1', 'edit', input, 'file-tool', 'File config.yaml');
    const risk = assessApproval(s, e);
    assert.equal(risk.category, 'workspace-edit');
    assert.equal(risk.automatic, true);
    for (const path of [join(f.dir, '.env'), join(f.dir, '..', 'outside.txt')])
      assert.equal(
        assessApproval(s, approvalEvidence('agy', 'outside', 'edit', { ...input, file_path: path }))
          .automatic,
        false,
      );
    for (const key of ['command', 'script', 'exec', 'shellCommand', 'scriptPath'])
      assert.equal(
        assessApproval(
          s,
          approvalEvidence('agy', 'script', 'edit', { ...input, [key]: 'execute code' }),
        ).automatic,
        false,
        key,
      );
    assert.equal(assessApproval(s, { ...e, extraPermissions: true }).automatic, false);
    assert.equal(assessApproval(s, { ...e, deletes: true }).automatic, false);
  } finally {
    await f.cleanup();
  }
});

test('risk-based AGY can edit different project files without one approval per edit', async () => {
  const f = fixture();
  f.config.defaultAgent = 'agy';
  let edits = 0;
  f.agent.handler = async (run) => {
    for (const name of ['first.yaml', 'second.py']) {
      const input = {
        Content: 'new content',
        Overwrite: true,
        file_path: join(f.dir, name),
        description: 'File ' + name,
        permission: 'edit',
      };
      const answer = await run.hooks.ask(
        {
          kind: 'approval',
          title: 'AGY edit',
          approvalEvidence: approvalEvidence('agy', randomUUID(), 'edit', input),
          approvalOptions: [
            { id: 'allow', label: 'Allow' },
            { id: 'deny', label: 'Deny' },
          ],
        },
        run.signal,
      );
      if ('allow' in answer && answer.allow) edits++;
    }
  };
  try {
    const message = incoming('edit project files');
    const session = f.store.create(message.route, 'agy', f.dir);
    session.approvalControl = { mode: 'risk-based', revision: 1 };
    session.approvalPolicy = 'default';
    f.store.save(session);
    await f.manager.receive(message);
    await f.manager.idle();
    assert.equal(edits, 2);
    assert.equal(f.manager.interactions().length, 0);
    const decisions = f.store
      .events(session.id)
      .filter((e) => e.type === 'decision')
      .map((e) => JSON.parse(e.text));
    assert.equal(decisions.length, 2);
    assert.ok(decisions.every((d) => d.source === 'rule'));
  } finally {
    await f.cleanup();
  }
});

test('a run grant never bulk-allows a pending high-risk or unknown action', async () => {
  const f = fixture();
  let processed = 0;
  f.agent.handler = async (run) => {
    const one = run.hooks.ask(command(run), run.signal);
    const two = run.hooks.ask(command(run, 'rm -rf important'), run.signal);
    const three = run.hooks.ask(command(run, 'python3 -c "do_work()"'), run.signal);
    await one;
    processed++;
    await run.hooks.ask(command(run), run.signal);
    processed++;
    await Promise.all([two, three]);
  };
  try {
    await f.manager.receive(incoming('work'));
    await until(() => f.manager.interactions().length === 3);
    const requests = f.manager.interactions();
    const low = requests.find((r) => r.approvalRisk?.level === 'low')!;
    assert.ok(!low.approvalOptions?.some((o) => o.id === 'auto'));
    f.manager.answer(low.sessionId, low.id, {
      allow: true,
      scope: 'class',
      offerId: low.approvalOffer!.id,
    });
    await until(() => processed === 2);
    assert.equal(f.store.get(low.sessionId)!.approvalControl?.mode, undefined);
    assert.equal(f.manager.interactions().length, 2);
    assert.deepEqual(
      f.manager
        .interactions()
        .map((r) => r.approvalRisk!.level)
        .sort(),
      ['high', 'unknown'],
    );
    for (const r of f.manager.interactions()) f.manager.answer(r.sessionId, r.id, { allow: false });
    await f.manager.idle();
    const audit = f.store.approvals.records(low.sessionId);
    assert.equal(audit.filter((r) => r.decision.source === 'grant').length, 1);
    assert.ok(
      audit
        .filter((r) => r.risk.level === 'high' || r.risk.level === 'unknown')
        .every((r) => r.decision.source === 'human'),
    );
    assert.ok(audit.every((r) => r.data.runId));
  } finally {
    await f.cleanup();
  }
});

test('class grants allow another bounded read but never protected files, and can be revoked while waiting', async () => {
  const f = fixture();
  writeFileSync(join(f.dir, 'one.txt'), 'one');
  writeFileSync(join(f.dir, 'two.txt'), 'two');
  let reads = 0;
  f.agent.handler = async (run) => {
    await run.hooks.ask(read(run, join(f.dir, 'one.txt')), run.signal);
    reads++;
    await run.hooks.ask(read(run, join(f.dir, 'two.txt')), run.signal);
    reads++;
    await run.hooks.ask(read(run, join(f.dir, '.env')), run.signal);
  };
  try {
    await f.manager.receive(incoming('read'));
    await until(() => f.manager.interactions().length === 1);
    const first = f.manager.interactions()[0]!;
    assert.ok(first.approvalOptions?.some((o) => o.id === 'class'));
    f.manager.answer(first.sessionId, first.id, {
      allow: true,
      scope: 'class',
      offerId: first.approvalOffer!.id,
    });
    await until(() => reads === 2 && f.manager.interactions().length === 1);
    const high = f.manager.interactions()[0]!;
    assert.equal(high.approvalRisk!.level, 'high');
    assert.ok(!high.approvalOptions?.some((o) => o.id === 'class'));
    assert.throws(
      () => f.manager.answer(high.sessionId, high.id, { allow: true, scope: 'class' }),
      /不支持/,
    );
    f.manager.answer(high.sessionId, high.id, { allow: false });
    await f.manager.idle();
    await f.manager.setApprovalPolicy(
      first.sessionId,
      'native',
      f.manager.approvalPolicyInfo(first.sessionId).revision,
      true,
    );
    await f.manager.receive(incoming('read'));
    await until(() => f.manager.interactions().length === 1);
    f.manager.stop(first.sessionId);
    await f.manager.idle();
    assert.equal(reads, 2);
  } finally {
    await f.cleanup();
  }
});

test('native request duplicates share one decision and native callbacks never receive framework scopes', async () => {
  const f = fixture();
  writeFileSync(join(f.dir, 'one.txt'), 'one');
  let answers: unknown[] = [];
  f.agent.handler = async (run) => {
    const r = read(run, join(f.dir, 'one.txt'));
    answers = await Promise.all([run.hooks.ask(r, run.signal), run.hooks.ask(r, run.signal)]);
  };
  try {
    await f.manager.receive(incoming('work'));
    await until(() => f.manager.interactions().length === 1);
    const request = f.manager.interactions()[0]!;
    f.manager.answer(request.sessionId, request.id, {
      allow: true,
      scope: 'class',
      offerId: request.approvalOffer!.id,
    });
    await f.manager.idle();
    assert.deepEqual(answers, [{ allow: true }, { allow: true }]);
    assert.equal(f.store.approvals.records(request.sessionId).length, 1);
    assert.throws(
      () => f.manager.answer(request.sessionId, request.id, { allow: true }),
      /已结束|不存在/,
    );
    const reopened = new Store(f.config.dataDir);
    try {
      assert.equal(reopened.approvals.records(request.sessionId).length, 1);
      assert.equal(
        reopened.approvals.records(request.sessionId)[0]!.nativeState,
        'native_unconfirmed',
      );
      const session = reopened.get(request.sessionId)!;
      const req = { ...request, id: randomUUID() };
      const { ApprovalService } = await import('../src/core/approval-service.js');
      const service = new ApprovalService(reopened);
      const info = service.inspect(session, req);
      req.approvalBoundary = info.boundary;
      req.approvalRisk = info.risk;
      assert.equal(service.automatic(session, req), undefined);
    } finally {
      reopened.close();
    }
  } finally {
    await f.cleanup();
  }
});

test('stale stage, changed native ID and expired requests cannot be approved', async () => {
  const f = fixture();
  f.agent.handler = async (run) => {
    await run.hooks.ask(command(run), run.signal);
  };
  try {
    await f.manager.receive(incoming('work'));
    await until(() => f.manager.interactions().length === 1);
    const request = f.manager.interactions()[0]!;
    const s = f.store.get(request.sessionId)!;
    s.nativeId = 'replaced';
    f.store.save(s);
    assert.throws(() => f.manager.answer(s.id, request.id, { allow: true }), /边界已变化/);
    assert.equal(f.store.approvals.records(s.id)[0]!.decision, undefined);
    f.manager.stop(s.id);
    await f.manager.idle();
  } finally {
    await f.cleanup();
  }
});

test('native settings inherit without a second choice and only advertise discovered native options', async () => {
  const f = fixture(),
    server = createDashboard(f.manager, 'test-token');
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  const root = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
  const headers = { Authorization: 'Bearer test-token', 'Content-Type': 'application/json' };
  let probes = 0;
  (f.agent as any).approvalModes = async () => {
    probes++;
    return ['on-request', 'never'];
  };
  try {
    const s = f.store.create(incoming('').route, 'codex', f.dir);
    const other = f.store.create(incoming('', 'bob', 'other').route, 'agy', f.dir);
    const path = root + `/api/sessions/${s.id}/approval-policy`;
    let data = (await (await fetch(path, { headers })).json()) as any;
    assert.equal(data.nativeSource, 'inherit');
    assert.equal(probes, 0);
    assert.equal(f.agent.inputs.length, 0);
    assert.deepEqual(
      data.nativeModes.map((m: any) => m.id),
      ['native'],
    );
    let response = await fetch(path, {
      method: 'POST',
      headers,
      body: JSON.stringify({ mode: 'native', frameworkMode: 'native', revision: data.revision }),
    });
    assert.equal(response.status, 200);
    data = await response.json();
    assert.equal(f.store.get(s.id)!.approvalPolicy, 'native');
    assert.equal(nativeApprovalPolicy(f.store.get(s.id)!), undefined);
    assert.equal(nativeApprovalReviewer(f.store.get(s.id)!), undefined);
    data = await (await fetch(path + '?refresh=1', { headers })).json();
    assert.equal(probes, 1);
    assert.deepEqual(
      data.nativeModes.map((m: any) => m.id),
      ['native', 'on-request', 'never'],
    );
    response = await fetch(path, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        mode: 'on-request-auto-review',
        frameworkMode: 'native',
        revision: data.revision,
      }),
    });
    assert.equal(response.status, 400);
    response = await fetch(path, {
      method: 'POST',
      headers,
      body: JSON.stringify({ mode: 'never', frameworkMode: 'native', revision: data.revision }),
    });
    assert.equal(response.status, 200);
    data = await response.json();
    assert.equal(data.nativeSource, 'session');
    response = await fetch(path, {
      method: 'POST',
      headers,
      body: JSON.stringify({
        mode: 'on-request',
        frameworkMode: 'risk-based',
        revision: data.revision,
      }),
    });
    assert.equal(response.status, 200);
    assert.equal(nativeApprovalReviewer(f.store.get(s.id)!), 'user');
    assert.equal(nativeApprovalPolicy(f.store.get(s.id)!), 'on-request');
    assert.equal(f.store.get(other.id)!.approvalControl, undefined);
    assert.equal(f.agent.inputs.length, 0);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    await f.cleanup();
  }
});

test('raw risk evidence stays private and native receipts correlate to the exact run', async () => {
  const f = fixture();
  let callback: ((id: string, state: 'native_accepted') => void) | undefined;
  f.agent.handler = async (run) => {
    run.hooks.nativeId('fixed-native');
    callback = run.hooks.approvalResult;
    const request = command(run);
    request.approvalEvidence.nativeRequestId = 'reused-native-request';
    (request.approvalEvidence as ApprovalEvidence).input = {
      secretMarker: 'private-risk-evidence',
    };
    await run.hooks.ask(request, run.signal);
  };
  try {
    await f.manager.receive(incoming('first'));
    await until(() => f.manager.interactions().length === 1);
    const first = f.manager.interactions()[0]!;
    assert.equal(first.approvalEvidence, undefined);
    assert.ok(
      !JSON.stringify(f.store.events(first.sessionId, 100)).includes('private-risk-evidence'),
    );
    f.manager.answer(first.sessionId, first.id, { allow: false });
    await f.manager.idle();
    const firstCallback = callback!;
    await f.manager.receive(incoming('second'));
    await until(() => f.manager.interactions().length === 1);
    const second = f.manager.interactions()[0]!;
    firstCallback('reused-native-request', 'native_accepted');
    assert.equal(
      f.store.approvals.records(first.sessionId).find((r) => r.id === first.id)!.nativeState,
      'decided',
    );
    f.manager.answer(second.sessionId, second.id, { allow: true });
    callback!('reused-native-request', 'native_accepted');
    await f.manager.idle();
    const audit = f.store.approvals.records(first.sessionId);
    assert.equal(audit.find((r) => r.id === second.id)!.nativeState, 'native_accepted');
    assert.equal(audit.find((r) => r.id === first.id)!.nativeState, 'decided');
    assert.ok(!JSON.stringify(audit).includes('private-risk-evidence'));
    const row = audit.find((r) => r.id === second.id)!;
    assert.throws(
      () => f.store.approvals.request(randomUUID(), second.sessionId, '', row.risk, row.data),
      /UNIQUE/,
    );
  } finally {
    await f.cleanup();
  }
});

test('native file proposals include every changed and renamed path and reject incomplete evidence', async () => {
  const { approvalEvidence } = await import('../src/agents/approval-evidence.js');
  const f = fixture();
  try {
    const s = f.store.create(incoming('').route, 'codex', f.dir);
    const path = join(f.dir, 'one.ts');
    const update = {
      path,
      kind: { type: 'update', movePath: null },
      diff: '@@ -1 +1 @@\n-old\n+new',
    };
    const proposal = approvalEvidence('codex', 'request', 'edit', { changes: [update] });
    assert.equal(assessApproval(s, proposal).level, 'medium');
    assert.deepEqual(proposal.paths, [path]);
    assert.equal(
      assessApproval(
        s,
        approvalEvidence('codex', 'delete', 'edit', {
          changes: [{ ...update, kind: { type: 'delete' } }],
        }),
      ).level,
      'high',
    );
    assert.equal(
      assessApproval(
        s,
        approvalEvidence('codex', 'rename', 'edit', {
          changes: [
            { ...update, kind: { type: 'update', movePath: join(f.dir, '../outside.ts') } },
          ],
        }),
      ).level,
      'high',
    );
    assert.equal(
      assessApproval(
        s,
        approvalEvidence('codex', 'partial', 'edit', {
          changes: [update, { diff: 'unknown target' }],
        }),
      ).level,
      'unknown',
    );
    assert.equal(
      assessApproval(
        s,
        approvalEvidence('codex', 'future', 'edit', {
          changes: [{ ...update, kind: { type: 'unrecognized' } }],
        }),
      ).level,
      'unknown',
    );
  } finally {
    await f.cleanup();
  }
});

test('Codex file approval uses the same native item proposal for bounded automatic approval', async () => {
  const { CodexAdapter } = await import('../src/agents/codex.js');
  const f = fixture();
  const command = join(f.dir, 'fake-codex.mjs');
  copyFileSync(new URL('./fixtures/fake-codex.mjs', import.meta.url), command);
  chmodSync(command, 0o755);
  const adapter = new CodexAdapter(command);
  (f.manager as any).agents.codex = adapter;
  try {
    const s = f.store.create(incoming('').route, 'codex', f.dir);
    s.approvalControl = { mode: 'risk-based', revision: 1 };
    f.store.save(s);
    // Exercise the adapter directly so the fixture prompt remains exact.
    await adapter.run({
      session: s,
      text: 'file-approval-fixture',
      signal: AbortSignal.timeout(5000),
      hooks: {
        nativeId(id) {
          s.nativeId = id;
        },
        text() {},
        activity() {},
        async ask(request) {
          assert.equal(request.approvalEvidence?.toolId, 'file-1');
          assert.equal(assessApproval(s, request.approvalEvidence).level, 'medium');
          return { allow: true };
        },
      },
    });
  } finally {
    await adapter.close();
    await f.cleanup();
  }
});

test('app-server preserves local command context and requires review for unknown contexts', async () => {
  const { CodexAdapter } = await import('../src/agents/codex.js');
  const f = fixture();
  const command = join(f.dir, 'fake-codex.mjs');
  copyFileSync(new URL('./fixtures/fake-codex.mjs', import.meta.url), command);
  chmodSync(command, 0o755);
  const adapter = new CodexAdapter(command);
  try {
    const session = f.store.create(incoming('').route, 'codex', f.dir);
    for (const [kind, environmentId, local] of [
      [null, null, true],
      ['command', '', true],
      ['exec', 'local', true],
      ['commandExecution', '  ', true],
      ['unknown', '', false],
      ['exec', 'remote', false],
    ] as const) {
      let asked = false;
      await adapter.run({
        session,
        text: 'command-context:' + JSON.stringify({ kind, environmentId }),
        signal: AbortSignal.timeout(5000),
        hooks: {
          nativeId(id) {
            session.nativeId = id;
          },
          text() {},
          activity() {},
          async ask(request) {
            asked = true;
            const evidence = request.approvalEvidence!;
            assert.equal(!!evidence.requireHuman, !local);
            assert.equal(evidence.environmentId, environmentId === 'remote' ? 'remote' : undefined);
            assert.equal(
              assessApproval(session, evidence).rule,
              local ? 'literal-pwd' : 'human-required',
            );
            return { allow: false };
          },
        },
      });
      assert.ok(asked);
    }
  } finally {
    await adapter.close();
    await f.cleanup();
  }
});
