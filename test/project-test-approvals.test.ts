import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  chmodSync,
  copyFileSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { assessApproval } from '../src/core/approval-risk.js';
import { approvalEvidence } from '../src/agents/approval-evidence.js';
import { fixture, incoming, until } from './helpers.js';
import type { AgentRun } from '../src/core/types.js';

function project(dir: string) {
  mkdirSync(join(dir, 'tests'), { recursive: true });
  mkdirSync(join(dir, 'src'), { recursive: true });
  writeFileSync(
    join(dir, 'pyproject.toml'),
    '[project]\nname = "sample"\n[tool.pytest.ini_options]\ntestpaths = ["tests"]\npythonpath = ["src"]\n',
  );
}
test('targeted and full pytest share project trust across native wrappers and report names', async () => {
  const f = fixture();
  try {
    project(f.dir);
    mkdirSync(join(f.dir, '.venv/bin'), { recursive: true });
    symlinkSync('/usr/bin/python3', join(f.dir, '.venv/bin/python'));
    const session = f.store.create(incoming('').route, 'codex', f.dir);
    const commands = [
      'pytest -q tests/test_sync.py::test_read --disable-warnings --junitxml=artifacts/targeted.xml',
      "/bin/zsh -lc 'UV_CACHE_DIR=.uv-cache uv run --no-sync pytest -q tests/test_sync.py tests/test_http.py --disable-warnings --junitxml=artifacts/targeted.xml'",
      "/bin/zsh -lc 'UV_CACHE_DIR=.uv-cache uv run --no-sync pytest -q --disable-warnings --junitxml=artifacts/full.xml'",
      'python3 -m pytest -q --junit-xml artifacts/full-v2.xml',
      '.venv/bin/python -m pytest -vv -k "http or daemon or launchctl"',
      '/bin/bash -c "PYTEST_DISABLE_PLUGIN_AUTOLOAD=1 pytest -q"',
      "pytest -k 'test_$(literal)'",
      'pytest -q tests/test_one.py && pytest -q tests/test_two.py',
    ];
    for (const command of commands) {
      const risk = assessApproval(
        session,
        approvalEvidence('codex', 'request', 'command', { command, cwd: f.dir }),
      );
      assert.equal(risk.level, 'medium', command);
      assert.equal(risk.automatic, true, command);
      assert.equal(risk.category, command.includes(' && ') ? 'bounded-commands' : 'project-test');
      assert.equal(risk.profile?.project, f.dir);
      assert.equal(risk.profile?.permissionScope, 'native-request');
      assert.equal(risk.version, '2');
    }
    // A descendant project inherits the session's root, never another session.
    project(join(f.dir, 'child'));
    assert.equal(
      assessApproval(
        session,
        approvalEvidence('codex', 'request', 'command', {
          command: 'pytest',
          cwd: join(f.dir, 'child'),
        }),
      ).automatic,
      true,
    );
    for (const agent of ['agy', 'claude', 'opencode', 'traecli'] as const) {
      assert.equal(
        assessApproval(
          { ...session, agent },
          approvalEvidence(agent, 'request', 'command', { command: 'pytest', cwd: f.dir }),
        ).automatic,
        true,
        agent,
      );
    }
  } finally {
    await f.cleanup();
  }
});

test('project trust permits explicit native test networking without pretending loopback isolation', async () => {
  const f = fixture();
  try {
    project(f.dir);
    const s = f.store.create(incoming('').route, 'codex', f.dir);
    const assess = (extra: unknown) =>
      assessApproval(
        s,
        approvalEvidence('codex', 'test', 'command', {
          command: 'pytest -q',
          cwd: f.dir,
          additionalPermissions: extra,
        }),
      );
    assert.equal(assess({ network: { enabled: true } }).automatic, true);
    assert.equal(assess({ network: { enabled: true } }).profile?.permissionScope, 'native-request');
    assert.equal(assess({ fileSystem: { write: [join(f.dir, 'artifacts')] } }).automatic, true);
    assert.equal(assess({ fileSystem: { write: ['/etc'] } }).level, 'high');
    assert.equal(assess({ fileSystem: { read: [join(f.dir, '.env')] } }).level, 'high');
    assert.equal(assess({ futurePermissions: true }).automatic, false);
    assert.equal(assess({ network: { enabled: true, future: true } }).automatic, false);
    assert.equal(assess({ fileSystem: { entries: [] } }).automatic, true);
    assert.equal(
      assess({
        fileSystem: {
          entries: [{ access: 'write', path: { type: 'path', path: join(f.dir, 'artifacts') } }],
        },
      }).automatic,
      true,
    );
    assert.equal(
      assess({
        fileSystem: { entries: [{ access: 'write', path: { type: 'path', path: '/etc' } }] },
      }).level,
      'high',
    );
    assert.equal(
      assess({
        fileSystem: {
          entries: [{ access: 'read', path: { type: 'glob_pattern', pattern: '**' } }],
        },
      }).automatic,
      false,
    );
    assert.equal(
      assessApproval(
        s,
        approvalEvidence('codex', 'net', 'command', {
          command: 'pytest',
          cwd: f.dir,
          networkApprovalContext: { host: 'example.com', protocol: 'https' },
        }),
      ).automatic,
      false,
    );
  } finally {
    await f.cleanup();
  }
});

test('test parsing never turns command composition, execution overrides or path escapes into an automatic grant', async () => {
  const f = fixture();
  try {
    project(f.dir);
    const s = f.store.create(incoming('').route, 'codex', f.dir);
    symlinkSync('/tmp', join(f.dir, 'escape'));
    const commands = [
      'pytest -q && launchctl kickstart -k gui/501/example.service',
      "/bin/zsh -lc 'UV_CACHE_DIR=.cache uv run --no-sync pytest; rm -rf important'",
      'pytest -q; python3 -c "danger()"',
      'pytest | cat',
      'pytest &',
      'pytest > output',
      'pytest $(whoami)',
      'pytest `whoami`',
      'pytest "${TARGET}"',
      'pytest tests/*.py',
      'pytest -q || launchctl kickstart example',
      '/tmp/zsh -lc "pytest -q"',
      'pytest "unterminated',
      'PATH=./bin pytest',
      'PYTHONPATH=/tmp pytest',
      'DATABASE_URL=postgres://live/db pytest',
      'uv run pytest',
      'uv run --with unsafe pytest',
      'uv run --no-sync --project /tmp pytest',
      'python3 -c "pytest.main()"',
      '/tmp/python -m pytest',
      'pytest --basetemp=tests',
      'pytest -p external_plugin',
      'pytest -o addopts=external',
      'pytest ../outside',
      'pytest --junitxml=../outside.xml',
      'pytest --junitxml=escape/out.xml',
      'UV_CACHE_DIR=escape/cache uv run --no-sync pytest',
      'pytest --rootdir=../outside',
      'pytest -c ../outside.ini',
      'pytest --junitxml=.github/workflows/task.yml',
    ];
    for (const command of commands)
      assert.equal(
        assessApproval(s, approvalEvidence('codex', 'id', 'command', { command, cwd: f.dir }))
          .automatic,
        false,
        command,
      );
    assert.equal(
      assessApproval(
        s,
        approvalEvidence('codex', 'id', 'command', {
          command: 'pytest && launchctl kickstart service',
          cwd: f.dir,
        }),
      ).level,
      'high',
    );
    const noProject = f.store.create(
      incoming('', 'other', 'other').route,
      'codex',
      join(f.dir, 'src'),
    );
    assert.equal(
      assessApproval(
        noProject,
        approvalEvidence('codex', 'id', 'command', { command: 'pytest', cwd: noProject.workspace }),
      ).automatic,
      false,
    );
  } finally {
    await f.cleanup();
  }
});

test('process arguments are data and loopback inspection recognizes only bounded read shapes', async () => {
  const f = fixture();
  try {
    const s = f.store.create(incoming('').route, 'codex', f.dir);
    const check = (command: string) =>
      assessApproval(s, approvalEvidence('codex', 'id', 'command', { command, cwd: f.dir }));
    assert.equal(
      check('/bin/zsh -lc "pgrep -fl \'pytest|collection_tasks|market_automation|daily_sync\'"')
        .level,
      'low',
    );
    assert.equal(check("pgrep -fl 'launchctl|rm|.env'").automatic, true);
    assert.equal(
      check(
        'curl -fsS --max-time 30 http://127.0.0.1:8780/api/collection-tasks -o artifacts/catalog.json',
      ).automatic,
      true,
    );
    assert.equal(
      check('curl -fsS http://localhost:4317/health --next --head http://127.0.0.1:8780/status')
        .automatic,
      true,
    );
    for (const command of [
      'curl -fsS http://127.0.0.1:8780/restart',
      'curl -fsS http://127.0.0.1:8780/api/delete',
      'curl -L http://127.0.0.1:8780/health',
      'curl http://127.0.0.1:8780/health?command=restart',
      'curl -X POST http://127.0.0.1:8780/health',
      'curl --data hello http://127.0.0.1:8780/health',
      'curl --config /tmp/config http://127.0.0.1/health',
      'curl http://127.0.0.1:8780/health -o ../outside',
      'curl http://127.0.0.1:8780/health --next http://example.com/health',
      'curl http://127.0.0.1.evil.example/health',
    ])
      assert.equal(check(command).automatic, false, command);
  } finally {
    await f.cleanup();
  }
});

test('risk mode auto-approves project tests across rounds without IM cards and leaves human-only operations pending', async () => {
  const f = fixture();
  let completed = 0;
  const request = (run: AgentRun, command: string) => ({
    kind: 'approval' as const,
    title: 'Run',
    detail: command,
    approvalEvidence: approvalEvidence(run.session.agent, String(++completed), 'command', {
      command,
      cwd: f.dir,
    }),
    approvalOptions: [
      { id: 'allow' as const, label: 'Allow' },
      { id: 'deny' as const, label: 'Deny' },
    ],
  });
  try {
    project(f.dir);
    const s = f.store.create(incoming('').route, 'codex', f.dir);
    s.approvalControl = { mode: 'risk-based', revision: 1 };
    f.store.save(s);
    f.agent.handler = async (run) => {
      await run.hooks.ask(
        request(run, 'uv run --no-sync pytest tests/test_one.py --junitxml=artifacts/one.xml'),
        run.signal,
      );
      await run.hooks.ask(
        request(
          run,
          "/bin/zsh -lc 'UV_CACHE_DIR=.uv-cache uv run --no-sync pytest -q --disable-warnings --junitxml=artifacts/full.xml'",
        ),
        run.signal,
      );
    };
    await f.manager.receive(incoming('test'));
    await f.manager.idle();
    await f.manager.receive(incoming('test again'));
    await f.manager.idle();
    assert.equal(f.manager.interactions().length, 0);
    const audit = f.store.approvals.records(s.id);
    assert.equal(audit.length, 4);
    assert.ok(
      audit.every((r) => r.decision.source === 'rule' && r.risk.rule === 'trusted-project-test'),
    );
    assert.ok(!f.channel.sent.some((r) => /审批编号|\/tab answer/.test(r.text)));
    await f.manager.receive(incoming(`/tab inspect ${audit[0]!.id}`));
    await f.manager.idle();
    assert.ok(
      f.channel.sent.some(
        (r) =>
          r.text.includes('风险规则自动') &&
          r.text.includes('trusted-project-test') &&
          r.text.includes('非操作系统隔离保证'),
      ),
    );
    assert.equal(f.agent.inputs.length, 2, 'inspection does not replay the native request');
    f.agent.handler = async (run) => {
      await run.hooks.ask(
        request(run, 'pytest && launchctl kickstart -k gui/501/example'),
        run.signal,
      );
    };
    await f.manager.receive(incoming('restart'));
    await until(() => f.manager.interactions().length === 1);
    const high = f.manager.interactions()[0]!;
    assert.equal(high.approvalRisk?.level, 'high');
    f.manager.answer(s.id, high.id, { allow: false });
    await f.manager.idle();
  } finally {
    await f.cleanup();
  }
});

test('project configuration paths and native test permission receipts remain scoped', async () => {
  const f = fixture();
  try {
    project(f.dir);
    const s = f.store.create(incoming('').route, 'codex', f.dir);
    const evidence = approvalEvidence('codex', 'id', 'command', { command: 'pytest', cwd: f.dir });
    for (const [file, text, automatic] of [
      [
        'pyproject.toml',
        '[project]\nname="sample"\n[tool.pytest.ini_options]\ntestpaths = [\n "tests",\n]\npythonpath = ["src"]\n',
        true,
      ],
      [
        'pyproject.toml',
        '[project]\nname="sample"\n[tool.pytest.ini_options]\ntestpaths=["tests"]\npythonpath=["/tmp/external"]\n',
        false,
      ],
      [
        'pyproject.toml',
        '[project]\nname="sample"\n[tool.pytest.ini_options]\ntestpaths=["../external"]\n',
        false,
      ],
      ['pytest.ini', '[pytest]\ntestpaths =\n tests\npythonpath = src\n', true],
      ['pytest.ini', '[pytest]\ntestpaths = tests\npythonpath = ../external\n', false],
    ] as const) {
      writeFileSync(join(f.dir, file), text);
      assert.equal(assessApproval(s, evidence).automatic, automatic, text);
    }
    // Native request extraction and the real adapter both retain extra permissions.
    writeFileSync(join(f.dir, 'pytest.ini'), '[pytest]\ntestpaths=tests\n');
    project(f.dir);
    const command = join(f.dir, 'fake-codex.mjs');
    copyFileSync(new URL('./fixtures/fake-codex.mjs', import.meta.url), command);
    chmodSync(command, 0o755);
    const { CodexAdapter } = await import('../src/agents/codex.js');
    const adapter = new CodexAdapter(command);
    let asked = 0;
    try {
      await adapter.run({
        session: s,
        text: 'pytest-approval-fixture',
        signal: AbortSignal.timeout(10000),
        hooks: {
          nativeId(id) {
            s.nativeId = id;
          },
          text() {},
          activity() {},
          async ask(request) {
            asked++;
            assert.equal(request.approvalEvidence?.extraPermissions, true);
            assert.equal(request.approvalEvidence?.toolId, 'pytest-1');
            assert.equal(assessApproval(s, request.approvalEvidence).automatic, true);
            return { allow: true };
          },
        },
      });
      const trace = readFileSync(join(f.dir, 'rpc-trace.jsonl'), 'utf8')
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      assert.equal(asked, 1);
      assert.ok(trace.some((m) => m.id === 'approval-1' && m.result?.decision === 'accept'));
      assert.ok(!trace.some((m) => m.result?.decision === 'acceptForSession'));
    } finally {
      await adapter.close();
    }
  } finally {
    await f.cleanup();
  }
});

test('manual project-test grants reuse only within the same session and remain revocable', async () => {
  const f = fixture();
  let step = 0;
  try {
    project(f.dir);
    const session = f.store.create(incoming('').route, 'codex', f.dir);
    f.agent.handler = async (run) => {
      for (const command of [
        'pytest tests/test_one.py',
        'pytest --junitxml=artifacts/full.xml',
        'pytest && launchctl kickstart service',
      ]) {
        await run.hooks.ask(
          {
            kind: 'approval',
            title: 'Run',
            detail: command,
            approvalEvidence: approvalEvidence('codex', String(++step), 'command', {
              command,
              cwd: f.dir,
            }),
            approvalOptions: [
              { id: 'allow', label: 'Allow' },
              { id: 'deny', label: 'Deny' },
            ],
          },
          run.signal,
        );
      }
    };
    await f.manager.receive(incoming('test'));
    await until(() => f.manager.interactions().length === 1);
    const first = f.manager.interactions()[0]!;
    assert.equal(first.approvalRisk?.category, 'project-test');
    f.manager.answer(session.id, first.id, { allow: true, scope: 'class' });
    await until(() => step === 3 && f.manager.interactions().length === 1);
    const high = f.manager.interactions()[0]!;
    assert.equal(high.approvalRisk?.level, 'high');
    f.manager.answer(session.id, high.id, { allow: false });
    await f.manager.idle();
    assert.equal(
      f.store.approvals.records(session.id).filter((r) => r.decision.source === 'grant').length,
      1,
    );
    // Another session in the same directory has no inherited class grant.
    f.agent.handler = async (run) => {
      await run.hooks.ask(
        {
          kind: 'approval',
          title: 'Run',
          detail: 'pytest',
          approvalEvidence: approvalEvidence('codex', String(++step), 'command', {
            command: 'pytest',
            cwd: f.dir,
          }),
          approvalOptions: [
            { id: 'allow', label: 'Allow' },
            { id: 'deny', label: 'Deny' },
          ],
        },
        run.signal,
      );
    };
    await f.manager.receive(incoming('other task', 'bob', 'other'));
    await until(() => f.manager.interactions().length === 1);
    const foreign = f.manager.interactions()[0]!;
    assert.notEqual(foreign.sessionId, session.id);
    f.manager.answer(foreign.sessionId, foreign.id, { allow: false });
    await f.manager.idle();
    await f.manager.setApprovalPolicy(
      session.id,
      'on-request',
      f.manager.approvalPolicyInfo(session.id).revision,
      true,
      'manual',
    );
    await f.manager.receive(incoming('again'));
    await until(() => f.manager.interactions().length === 1);
    const afterRevoke = f.manager.interactions()[0]!;
    assert.equal(afterRevoke.sessionId, session.id);
    f.manager.answer(session.id, afterRevoke.id, { allow: false });
    await f.manager.idle();
  } finally {
    await f.cleanup();
  }
});
