import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { approvalEvidence } from '../src/agents/approval-evidence.js';
import { approvalBoundary, approvalControlMode } from '../src/core/approval-control.js';
import {
  assessApproval,
  eligibleApproval,
  hasVerifiedWorkspaceSandbox,
} from '../src/core/approval-risk.js';
import { executionPlan } from '../src/core/execution-policy.js';
import { ApprovalService } from '../src/core/approval-service.js';
import { Store } from '../src/core/store.js';
import type { Channel, Interaction, Session } from '../src/core/types.js';
import { fixture, incoming, until } from './helpers.js';

function command(s: Session, command: string, extra: Record<string, unknown> = {}) {
  return assessApproval(
    s,
    approvalEvidence(s.agent, 'id', 'command', { cwd: s.workspace, command, ...extra }),
  );
}

test('read-only command stages, literal searches and bounded directory changes', async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const s = f.store.create(incoming('').route, 'codex', f.dir);
  mkdirSync(join(f.dir, 'src'));
  writeFileSync(join(f.dir, 'src/index.ts'), 'foo');
  writeFileSync(join(f.dir, '.env'), 'private');
  symlinkSync('/tmp', join(f.dir, 'src/escape'));
  symlinkSync(join(f.dir, '.env'), join(f.dir, 'src/link'));
  for (const text of [
    'ls -la src',
    'ls --color=auto -Ah1FtSrRd src',
    'pwd',
    '/bin/pwd',
    'git status',
    'git log -n 10 | head -n 5',
    'rg foo src | wc -l',
    'cd src && cat index.ts 2>&1',
    'cat src/index.ts 2>/dev/null | tail --lines=3 | nl -b a',
    "rg -n -g '*.ts' 'a|b' src | head -c 12",
    'grep -r -f src/index.ts src | wc -w',
    "find . -type f -name '*.ts' -maxdepth 3 -print",
    'git -C src --no-pager diff --stat',
    'git branch -a',
    'git tag --list',
    'git -P show HEAD:src/index.ts',
    'git rev-parse --short HEAD',
    'git ls-files',
    'git describe --tags',
    'git shortlog -s',
    'git blame src/index.ts',
    'which git',
    'uname -a',
    'date -u',
    'ps aux | grep node',
    'ps -ef',
    'ps -eo pid,ppid,cmd',
    'stat -c %s src/index.ts',
    'file -b src/index.ts',
    'stat src/index.ts',
    "bash -lc 'cd src && cat index.ts | head -n 1'",
  ]) {
    const risk = command(s, text);
    assert.equal(risk.automatic, true, text);
    assert.ok(eligibleApproval(risk) && risk.scope, text);
  }
  for (const text of [
    'cat .env',
    'ls .ssh',
    'cat src/link',
    'cd src && cat link',
    'cd src/escape && pwd',
    'cat src/escape/a',
    'cat src/a.ts > out.txt',
    'cat src/index.ts >> out',
    'cat src/index.ts | bash',
    'cat src/index.ts | env',
    'cat src/*.ts',
    'ls [ab]*',
    'cat $HOME/file',
    'ls $(pwd)',
    'ls `pwd`',
    'ls || pwd',
    'ls |',
    'cd /tmp && ls',
    'rg foo /tmp',
    'rg .env --files',
    'grep .env -e foo',
    'rg --pre tool foo',
    'rg --pre-glob foo bar',
    'grep -f .env foo',
    'rg --file=/etc/passwd foo',
    'find . -delete',
    'find . -exec rm {} +',
    'find . -execdir echo {} +',
    'find . -ok foo',
    'find . -okdir foo',
    'find . -fprint a',
    'find . -fls a',
    'find . -fprintf a foo',
    'find /etc -name abc',
    'git branch -D foo',
    'git branch -d foo',
    'git branch -m foo',
    'git branch new',
    'git tag new',
    'git tag -l -d foo',
    'git log --output=out',
    'git diff --ext-diff',
    'git -C /tmp status',
    'git show HEAD:.env',
    'env',
    'printenv',
    'ps -eo pid,environ',
    'date -s today',
  ]) {
    const risk = command(s, text);
    assert.equal(risk.automatic, false, text);
    assert.equal(risk.scope, undefined, text);
  }
  for (const text of ['ls | rm a', 'cat "$(git push)"', "bash -c 'git reset --hard'"])
    assert.equal(command(s, text).level, 'high', text);
  for (const extra of [
    { env: { a: 'b' } },
    { additionalPermissions: { network: { enabled: true } } },
    { futureAction: true },
  ])
    assert.equal(command(s, 'ls', extra).automatic, false);
});

test('native receipts, project identity and extra permissions gate project checks', async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const s = f.store.create(incoming('').route, 'codex', f.dir);
  s.executionPolicy = { version: 1, preset: 'risk', boundary: 'workspace' };
  mkdirSync(join(f.dir, 'src'));
  const state = {
    agent: s.agent,
    verification: 'native-reported',
    sandbox: 'workspaceWrite',
    networkAccess: false,
    at: 1,
  } as const;
  const verified = { ...s, nativeApprovalState: state };
  assert.ok(hasVerifiedWorkspaceSandbox(verified));
  for (const text of ['npm test', 'cargo test', 'go vet ./...', 'pytest'])
    assert.equal(command(verified, text).scope, undefined);
  for (const file of ['package.json', 'Cargo.toml', 'go.mod', 'pytest.ini'])
    writeFileSync(join(f.dir, file), file === 'pytest.ini' ? '[pytest]' : '{}');
  for (const text of [
    'npm test',
    'npm run check',
    'npm run docs:check',
    'pnpm test',
    'pnpm run build',
    'yarn test',
    'npx tsc --noEmit',
    'tsc --noEmit',
    'npx vitest run src',
    'vitest run --config vitest.config.ts',
    'cargo test',
    'cargo check --manifest-path Cargo.toml',
    'cargo clippy',
    'go test ./...',
    'go vet ./...',
    'pytest -q',
    'python -m pytest',
    'uv run --no-sync pytest',
    'cd src && npm run lint',
  ]) {
    for (const session of [
      s,
      { ...s, nativeApprovalState: { ...state, networkAccess: true } },
      { ...s, nativeApprovalState: { ...state, verification: 'launch-configured' as const } },
    ]) {
      const risk = command(session, text);
      assert.equal(risk.automatic, false, text);
      assert.ok(eligibleApproval(risk) && risk.scope, text);
      assert.match(risk.reason, /首次需确认/);
    }
    const risk = command(verified, text);
    assert.equal(risk.automatic, true, text);
    assert.equal(risk.profile?.project, f.dir, text);
    assert.equal(risk.rule, 'trusted-project-test', text);
    assert.equal(
      command(verified, text, { additionalPermissions: { network: { enabled: true } } }).scope,
      undefined,
    );
  }
  for (const text of [
    'npm run install',
    'npx vitest run --config /tmp/c',
    'cargo test --manifest-path=../Cargo.toml',
    'go test -exec foo',
    'npm test | head',
    'npm test | npm test',
    'pytest | cat',
    'go vet ../external',
  ])
    assert.equal(command(verified, text).scope, undefined, text);
  for (const text of ['npm test && npm run check', 'curl http://localhost:8000/health']) {
    assert.equal(command(verified, text).automatic, true);
    assert.equal(command(s, text).automatic, false);
  }
  assert.equal(
    command({ ...s, nativeApprovalState: { ...state, sandbox: 'readOnly' } }, 'npm test').automatic,
    true,
  );
});

test('subtree grants use the common parent and never authorize protected or unrelated edits', async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const s = f.store.create(incoming('').route, 'codex', f.dir);
  const service = new ApprovalService(f.store);
  for (const name of ['src/core', 'src/web', 'src2'])
    mkdirSync(join(f.dir, name), { recursive: true });
  const request = (...paths: string[]): Interaction => {
    const evidence = approvalEvidence('codex', paths.join(','), 'edit', {
      cwd: f.dir,
      changes: Object.fromEntries(paths.map((p) => [p, { kind: 'update' }])),
    });
    return {
      id: evidence.nativeRequestId,
      sessionId: s.id,
      kind: 'approval',
      title: 'edit',
      detail: '',
      createdAt: 0,
      approvalRunId: 'a',
      approvalRisk: assessApproval(s, evidence),
      approvalBoundary: approvalBoundary(s),
      approvalEvidence: evidence,
    };
  };
  const scope = request('src/index.ts').approvalRisk!.scope!;
  assert.equal(scope.key, request('src/core/a.ts', 'src/web/b.ts').approvalRisk!.scope!.key);
  assert.match(scope.label, /「src」及子目录/);
  const grantId = f.store.approvals.grant(
    s.id,
    approvalBoundary(s),
    'workspace-edit',
    'request',
    'a',
    scope,
  );
  for (const p of ['src/core/a.ts', 'src/web/b.ts'])
    assert.deepEqual(service.automatic(s, request(p)), { source: 'grant', grantId });
  for (const p of ['src/.env', 'src/package.json', 'package.json', 'src2/a.ts', 'a.ts'])
    assert.equal(service.automatic(s, request(p)), undefined);
});

test('session grants expire on revoke, pause, boundary changes and restart, independently of endRun', async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const s = f.store.create(incoming('').route, 'codex', f.dir);
  const db = f.store.approvals,
    boundary = approvalBoundary(s),
    scope = command(s, 'pwd').scope!;
  const issue = () => db.grant(s.id, boundary, 'workspace-read', 'id', 'a', scope, 'session');
  const match = () => db.match(s.id, boundary, 'workspace-read', 'b', scope.key);
  const start = Date.now();
  const id = issue();
  db.endRun(s.id, 'a');
  db.endRun(s.id, 'b');
  assert.equal(match(), id);
  const grant = db.list(s.id, boundary)[0]!;
  assert.equal(grant.persistence, 'session');
  assert.ok(grant.expiresAt >= start + 86400000);
  db.revoke(s.id, id);
  assert.equal(match(), undefined);
  issue();
  db.setPaused(s.id, true);
  db.setPaused(s.id, false);
  assert.equal(match(), undefined);
  issue();
  f.store.save({ ...s, nativeId: 'new' });
  f.store.save(s);
  assert.equal(match(), undefined);
  issue();
  const restarted = new Store(f.config.dataDir);
  try {
    assert.equal(match(), undefined);
  } finally {
    restarted.close();
  }
});

for (const scope of ['class', 'session'] as const)
  test(`Pi ${scope} grants close pending siblings once, with a separate decision per card`, async (t) => {
    const f = fixture();
    t.after(f.cleanup);
    const s = f.store.create(incoming('').route, 'pi', f.dir);
    assert.equal(approvalControlMode(s), 'manual');
    assert.equal(executionPlan(s).preset, 'ask');
    f.config.approvalBatchMs = 0;
    const opened: string[] = [],
      closed: string[] = [];
    (f.channel as Channel).sendInteraction = async (_, r) => {
      opened.push(r.id);
      return {
        async close() {
          closed.push(r.id);
        },
      };
    };
    f.agent.handler = async ({ hooks, signal }) => {
      await Promise.all(
        ['a', 'b', 'c'].map((id) =>
          hooks.ask(
            {
              kind: 'approval',
              title: 'write',
              detail: id,
              approvalEvidence: approvalEvidence(
                'pi',
                id,
                'edit',
                { path: id, cwd: f.dir, content: 'ok' },
                id,
                'write',
              ),
            },
            signal,
          ),
        ),
      );
    };
    await f.manager.receive(incoming('go'));
    await until(() => opened.length === 3);
    const first = f.manager.interactions()[0]!;
    assert.ok(
      first.approvalOptions?.some((o) => o.id === scope) ||
        first.approvalOffer?.sessionOption?.id === scope,
    );
    f.manager.answer(s.id, first.id, {
      allow: true,
      scope,
      ...(scope === 'class' ? { offerId: first.approvalOffer!.id } : {}),
    });
    assert.equal(f.manager.interactions().length, 0);
    await f.manager.idle();
    assert.deepEqual(closed.sort(), opened.sort());
    const events = f.store
      .events(s.id)
      .filter((e) => e.type === 'interaction_closed')
      .map((e) => JSON.parse(e.text));
    assert.equal(events.length, 3);
    assert.equal(
      events.filter((e) => e.automatic && e.status === 'allowed' && e.scope === 'once').length,
      2,
    );
    assert.equal(f.store.approvals.metrics(s.id).reused, 2);
    if (scope === 'session') {
      await f.manager.receive(incoming('again'));
      await f.manager.idle();
      assert.equal(f.store.approvals.metrics(s.id).reused, 5);
      assert.equal(f.manager.approvalPolicyInfo(s.id).grants[0]?.persistence, 'session');
    } else assert.equal(f.manager.approvalPolicyInfo(s.id).grants.length, 0);
  });

test('Pi risk mode uses the shared service and advertises runAs isolation', async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const { PiAdapter } = await import('../src/agents/pi.js');
  const caps = await new PiAdapter('pi', [], { uid: 1001, gid: 1001 }).executionCapabilities();
  assert.deepEqual(caps.presets, ['inherit', 'ask', 'risk']);
  assert.deepEqual(caps.boundaries, ['inherit']);
  assert.match(caps.detail, /1001/);
  const s = f.store.create(incoming('').route, 'pi', f.dir);
  s.executionPolicy = { version: 1, preset: 'risk', boundary: 'inherit' };
  f.store.save(s);
  assert.equal(approvalControlMode(s), 'risk-based');
  assert.equal(executionPlan(s).framework, 'risk-based');
  f.agent.handler = async ({ hooks, signal }) => {
    await hooks.ask(
      {
        kind: 'approval',
        title: 'Command',
        detail: 'pwd',
        approvalEvidence: approvalEvidence('pi', 'test', 'command', { command: 'pwd', cwd: f.dir }),
      },
      signal,
    );
  };
  await f.manager.receive(incoming('go'));
  await f.manager.idle();
  assert.equal(f.store.approvals.metrics(s.id).byRule, 1);
});

test('Pi extension restricts searches to workspace paths and approves registered task writes', async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const { PiRunExtension } = await import('../src/agents/pi-extension.js');
  const extension = new PiRunExtension({ url: 'http://127.0.0.1:1234', token: 'test' });
  const source = extension.source();
  const config = JSON.parse(source.match(/const config = (.*);/)![1]!);
  const module = await import(
    'data:text/javascript;base64,' + Buffer.from(source).toString('base64')
  );
  let ready!: () => Promise<void>,
    call!: (name: string, path: string) => Promise<{ block: boolean } | undefined>;
  const ctx = {
    cwd: f.dir,
    ui: {
      notify() {},
      async input() {
        return undefined;
      },
    },
    sessionManager: { getSessionFile: () => '' },
  };
  module.default({
    registerMcpServer() {},
    registerCommand(_: string, c: any) {
      ready = () => c.handler('', ctx);
    },
    on(_: string, fn: any) {
      call = (name, path) => fn({ toolName: name, input: { path }, toolCallId: 'tool' }, ctx);
    },
    getActiveTools: () => config.requiredTools,
  });
  await ready();
  mkdirSync(join(f.dir, 'src'));
  mkdirSync(join(f.dir, '.ssh'));
  writeFileSync(join(f.dir, 'src/a'), 'x');
  writeFileSync(join(f.dir, '.env'), 'x');
  symlinkSync(join(f.dir, 'src'), join(f.dir, 'link'));
  for (const tool of ['ls', 'grep', 'find']) {
    for (const path of ['.', 'src', 'src/a']) assert.equal(await call(tool, path), undefined);
    for (const path of ['..', 'src/..', '.ssh', '.env', 'link', '@src', '~', 'missing'])
      assert.ok((await call(tool, path))?.block, path);
  }
  assert.ok((await call('read', 'src'))?.block);
  assert.equal(await call('mcp__tab_ai_tasks__task_create', '.'), undefined);
  assert.equal(await call('mcp__tab_ai_tasks__task_report', '.'), undefined);
  assert.ok((await call('mcp__tab_ai_tasks__unknown', '.'))?.block);
});

test('project grants settle pending checks and persist across turns without widening native decisions', async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const s = f.store.create(incoming('').route, 'codex', f.dir);
  s.executionPolicy = { version: 1, preset: 'risk', boundary: 'workspace' };
  f.store.save(s);
  writeFileSync(join(f.dir, 'package.json'), '{}');
  const answers: unknown[] = [];
  f.agent.handler = async ({ hooks, signal, text }) => {
    hooks.nativeId('same');
    hooks.approvalState?.({
      agent: 'codex',
      nativeId: 'same',
      verification: text === 'verified' ? 'native-reported' : 'launch-configured',
      sandbox: 'workspaceWrite',
      networkAccess: false,
    });
    answers.push(
      ...(await Promise.all(
        ['npm test', 'npm run typecheck', 'npm run lint'].map((command) =>
          hooks.ask(
            {
              kind: 'approval',
              title: 'test',
              detail: command,
              approvalEvidence: approvalEvidence('codex', command, 'command', {
                cwd: f.dir,
                command,
              }),
              approvalOptions: [
                { id: 'allow', label: 'Allow' },
                { id: 'deny', label: 'Deny' },
              ],
            },
            signal,
          ),
        ),
      )),
    );
  };
  f.manager.submit(s.id, 'first');
  await until(() => f.manager.interactions().length === 3);
  const first = f.manager.interactions()[0]!;
  assert.equal(first.approvalOffer?.sessionOption?.id, 'session');
  f.manager.answer(s.id, first.id, { allow: true, scope: 'session' });
  assert.equal(f.manager.interactions().length, 0);
  await f.manager.idle();
  f.manager.submit(s.id, 'second');
  await f.manager.idle();
  assert.equal(f.store.approvals.metrics(s.id).reused, 5);
  f.manager.submit(s.id, 'verified');
  await f.manager.idle();
  assert.equal(f.store.approvals.metrics(s.id).byRule, 3);
  assert.equal(f.manager.approvalPolicyInfo(s.id).grants.length, 0);
  assert.deepEqual(answers, Array(9).fill({ allow: true }));
});
