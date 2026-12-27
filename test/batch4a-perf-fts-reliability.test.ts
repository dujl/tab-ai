import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { discoverProjectScripts, runProjectScript } from '../src/core/project-scripts.js';
import { Store } from '../src/core/store.js';
import { searchTasks } from '../src/core/task-search.js';
import { ToolProgress } from '../src/core/tool-progress.js';
import { createDashboard } from '../src/web/server.js';
import { fixture, incoming } from './helpers.js';

function workspace(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'tab-batch4a-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

async function dashboard(t: TestContext) {
  const f = fixture();
  const session = f.store.create(incoming('').route, 'codex', f.dir);
  const server = createDashboard(f.manager, 'token');
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await f.cleanup();
  });
  const url = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/api';
  function request(path: string, data?: unknown, etag = '') {
    return fetch(url + path, {
      method: data === undefined ? 'GET' : 'POST',
      headers: { Authorization: 'Bearer token', 'If-None-Match': etag },
      body: JSON.stringify(data),
    });
  }
  return { ...f, session, request };
}

test('state cache ignores transient event traffic but observes session, stage, user, capability and ledger writes', async (t) => {
  const { store, agent, session, request } = await dashboard(t);
  Object.assign(agent, { supportsPlans: true, requiresPlanDiscovery: true });
  const stage = store.stages.list(session.id)[0]!;
  for (let i = 0; i < 10; i++)
    store.create({ ...session.route, thread: String(i) }, 'codex', session.workspace);
  const listAll = t.mock.method(store.stages, 'listAll');
  const latest = t.mock.method(store, 'latestEventsByTypes');
  const perSession = [
    t.mock.method(store.stages, 'list'),
    t.mock.method(store, 'latestEvent'),
    t.mock.method(store, 'task'),
  ];
  const first = await request('/state');
  let etag = first.headers.get('etag')!;
  assert.equal((await first.json()).sessionCapabilities[session.id].plans, false);
  const state = store.stateRevision;
  let events = store.eventRevision;
  for (const type of [
    'tool',
    'agent_tool',
    'usage',
    'activity',
    'assistant',
    'response',
    'system',
  ]) {
    const e = store.event(session.id, type, 'one');
    store.updateEvent(e.id, 'two');
    events += 2;
    assert.equal(store.eventRevision, events);
    assert.equal(store.stateRevision, state);
  }
  assert.equal((await request('/state', undefined, etag)).status, 304);
  assert.equal(listAll.mock.callCount(), 1);
  assert.equal(latest.mock.callCount(), 1);
  for (const call of perSession) assert.equal(call.mock.callCount(), 0);
  for (const write of [
    () => store.save({ ...session, title: 'updated' }),
    () => store.event(session.id, 'user', 'objective'),
    () =>
      store.event(
        session.id,
        'agent_capabilities',
        JSON.stringify({ agent: session.agent, nativeId: null, model: null, plans: true }),
      ),
    () => store.event(session.id, 'context_reset', '{}'),
    () => store.stages.save({ ...stage, reason: 'relay' }),
  ]) {
    const before = store.stateRevision;
    write();
    assert.ok(store.stateRevision > before);
    const response = await request('/state', undefined, etag);
    assert.equal(response.status, 200);
    etag = response.headers.get('etag')!;
    await response.text();
  }
  const before = store.stateRevision;
  store.usage.begin(session, 'ledger', 'turn');
  assert.ok(store.stateRevision > before);
  const started = store.stateRevision;
  store.usage.record(
    session,
    { source: 'codex', totalScope: 'query', total: { inputTokens: 10 } },
    'ledger',
  );
  assert.ok(store.stateRevision > started);
});

test('batch projections match individual lookups and only committed writes advance revisions', (t) => {
  const dir = workspace(t);
  const store = new Store(dir);
  const db = new DatabaseSync(join(dir, 'state.sqlite'));
  t.after(() => {
    db.close();
    store.close();
  });
  const types = ['agent_capabilities', 'context_reset'];
  for (let i = 0; i < 4; i++) {
    const s = store.create(incoming('', 'alice', String(i)).route, 'codex', dir);
    store.stages.create(s, 'relay', 'failed');
    if (i)
      for (const type of types) {
        store.event(s.id, type, 'first');
        store.event(s.id, type, 'last');
      }
  }
  const stages = store.stages.listAll();
  const latest = store.latestEventsByTypes(types);
  for (const s of store.list()) {
    assert.deepEqual(stages.get(s.id), store.stages.list(s.id));
    for (const type of types)
      assert.deepEqual(latest.get(s.id)?.get(type), store.latestEvent(s.id, type));
  }
  const state = store.stateRevision,
    events = store.eventRevision;
  assert.throws(() =>
    store.atomic(() => {
      store.event('other', 'user', 'x');
      throw Error('abort');
    }),
  );
  assert.equal(store.stateRevision, state);
  assert.equal(store.eventRevision, events);
  const legacy = store.revision;
  db.exec("INSERT INTO events(session_id,type,text,at) VALUES ('other','tool','x',1)");
  assert.ok(store.revision > legacy);
  assert.equal(store.eventRevision, events + 1);
  assert.equal(store.stateRevision, state + 1);
});

test('FTS migrates legacy messages once, indexes only conversation events and follows edits and deletes', (t) => {
  const dir = workspace(t);
  const db = new DatabaseSync(join(dir, 'state.sqlite'));
  db.exec(`CREATE TABLE events(id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT, type TEXT, text TEXT, at INTEGER);
    INSERT INTO events(session_id,type,text,at) VALUES
      ('a','user','支付回调记录',1),('b','assistant','Testing "quotes" here',2),
      ('c','tool','ignored',3),('d','agent_tool','ignored',4),('e','usage','ignored',5);`);
  let store = new Store(dir);
  t.after(() => {
    db.close();
    store.close();
  });
  assert.equal(store.ftsEnabled, true);
  assert.deepEqual(store.ftsMatchSessionIds(['付回调', 'esting']), new Set(['a', 'b']));
  assert.deepEqual(store.ftsMatchSessionIds(['"quotes"']), new Set(['b']));
  assert.equal(store.ftsMatchSessionIds(['回调']), undefined);
  assert.equal(
    db.prepare("SELECT count(*) AS n FROM events_fts WHERE events_fts MATCH 'ignored'").get()!.n,
    0,
  );
  const { tableRows } = store.dbStats();
  assert.equal(tableRows.events_fts, 2);
  assert.ok(!Object.keys(tableRows).some((name) => name.startsWith('events_fts_')));
  store.close();
  store = new Store(dir);
  assert.equal(
    db.prepare("SELECT count(*) AS n FROM schema_migrations WHERE id='events_fts_v1'").get()!.n,
    1,
  );
  assert.deepEqual(store.ftsMatchSessionIds(['testing']), new Set(['b']));
  store.updateEvent(1, '新的索引');
  db.exec(
    "UPDATE events SET type='tool' WHERE id=2; UPDATE events SET type='assistant' WHERE id=3",
  );
  assert.deepEqual(store.ftsMatchSessionIds(['付回调', 'testing']), new Set());
  assert.deepEqual(store.ftsMatchSessionIds(['的索引', 'ignored']), new Set(['a', 'c']));
  db.exec('DELETE FROM events WHERE id IN (1,3)');
  assert.deepEqual(store.ftsMatchSessionIds(['的索引', 'ignored']), new Set());
});

test('unicode61 and unavailable FTS5 preserve substring search across restarts', async (t) => {
  const dir = workspace(t);
  const exec = DatabaseSync.prototype.exec;
  let missingFts = false;
  const mock = t.mock.method(
    DatabaseSync.prototype,
    'exec',
    function (this: DatabaseSync, sql: string) {
      if (sql.includes('CREATE VIRTUAL TABLE IF NOT EXISTS events_fts')) {
        if (missingFts) throw Error('no such module: fts5');
        if (sql.includes("tokenize='trigram'")) throw Error('no such tokenizer: trigram');
      }
      return exec.call(this, sql);
    },
  );
  const tasks = [{ key: 'a', sessionId: 'a', objective: '', title: '', criteria: '' }];
  let store = new Store(dir);
  t.after(() => store.close());
  store.event('a', 'assistant', 'testing 数据库');
  assert.deepEqual(store.ftsMatchSessionIds(['testing']), new Set(['a']));
  assert.equal(store.ftsMatchSessionIds(['数据库']), undefined);
  assert.equal(store.ftsMatchSessionIds(['']), undefined);
  assert.equal((await searchTasks(tasks, store, 'esting')).length, 1);
  store.close();
  missingFts = true;
  const warn = t.mock.method(console, 'warn', () => {});
  store = new Store(dir);
  assert.equal(warn.mock.callCount(), 1);
  assert.equal(store.ftsEnabled, false);
  store.event('a', 'user', 'offline');
  assert.equal(store.ftsMatchSessionIds(['offline']), undefined);
  assert.equal((await searchTasks(tasks, store, 'offline')).length, 1);
  store.close();
  mock.mock.restore();
  store = new Store(dir);
  assert.deepEqual(store.ftsMatchSessionIds(['offline']), new Set(['a']));
  assert.equal(store.ftsMatchSessionIds(['数据库']), undefined);
});

test('FTS skips unrelated message scans without changing normalized, short or partial CJK matches', async (t) => {
  const store = new Store(workspace(t));
  t.after(() => store.close());
  const tasks = ['a', 'b', 'c'].map((sessionId) => ({
    key: sessionId,
    sessionId,
    objective: '',
    title: '',
    criteria: '',
  }));
  store.event('a', 'assistant', 'A needle in text 支付成功，回调完成');
  store.event('b', 'user', '搜索 ＥＸＣＥＬ');
  store.event('c', 'tool', 'needle 搜索');
  const scan = t.mock.method(store, 'searchMessages');
  const hits = await searchTasks(tasks, store, 'needle');
  assert.deepEqual(
    hits.map((h) => h.key),
    ['a'],
  );
  assert.deepEqual(
    scan.mock.calls.map((c) => c.arguments[0]),
    ['a'],
  );
  const fallback = { searchMessages: store.searchMessages.bind(store) };
  for (const query of ['搜', '搜索', 'excel', '支付回调', '支付   回调', 'needle', '付成功']) {
    const expected = await searchTasks(tasks, fallback, query);
    assert.ok(expected.length, query);
    assert.deepEqual(await searchTasks(tasks, store, query), expected);
  }
});

test('daily maintenance removes old noise, closed tools and orphan blobs, and stops on close', (t) => {
  const dir = workspace(t);
  const store = new Store(dir);
  const s = store.create(incoming('').route, 'codex', dir);
  store.save({ ...s, status: 'closed' });
  for (const type of ['user', 'usage', 'tool', 'agent_tool', 'activity'])
    store.event(s.id, type, 'old');
  const db = new DatabaseSync(join(dir, 'state.sqlite'));
  db.exec('UPDATE events SET at=1');
  db.close();
  const { ref } = store.blobs.put('orphan');
  utimesSync(join(dir, 'blobs', ref.slice(0, 2), ref + '.txt'), 1, 1);
  store.runMaintenanceOnce();
  assert.deepEqual(
    store.events(s.id).map((e) => e.type),
    ['user'],
  );
  assert.equal(store.blobs.get(ref), undefined);
  const run = t.mock.method(store, 'runMaintenanceOnce');
  t.mock.timers.enable({ apis: ['setInterval'] });
  store.startScheduledMaintenance({ intervalMs: 20, olderThanDays: 10 });
  store.startScheduledMaintenance({ intervalMs: 20 });
  t.mock.timers.tick(20);
  assert.equal(run.mock.callCount(), 1);
  assert.equal(run.mock.calls[0]!.arguments[0], 10);
  store.close();
  t.mock.timers.tick(40);
  assert.equal(run.mock.callCount(), 1);
});

test('recovery reclaims dead terminals and pre-boot manual detachments only', (t) => {
  const dir = workspace(t);
  const store = new Store(dir);
  t.after(() => store.close());
  const detach = (thread: string, lock?: string) => {
    const session = store.create(incoming('', 'alice', thread).route, 'codex', dir);
    store.save({ ...session, status: 'detached' });
    const native = join(dir, 'native', session.id);
    if (lock) {
      mkdirSync(native, { recursive: true });
      writeFileSync(join(native, 'daemon.lock'), lock);
    }
    return session.id;
  };
  const dead = detach('dead', '2147483647'),
    live = detach('live', String(process.pid)),
    bad = detach('bad', '{'),
    old = detach('old'),
    recent = detach('recent');
  store.recover({ bootTimeMs: Date.now() });
  assert.equal(store.get(dead)?.status, 'idle');
  assert.match(store.latestEvent(dead, 'system')!.text, /进程已退出/);
  assert.equal(existsSync(join(dir, 'native', dead, 'daemon.lock')), false);
  assert.equal(store.get(recent)?.status, 'detached');
  store.recover({ bootTimeMs: Date.now() + 10_000 });
  assert.equal(store.get(old)?.status, 'idle');
  assert.match(store.latestEvent(old, 'system')!.text, /宿主机已重启/);
  for (const id of [live, bad]) assert.equal(store.get(id)?.status, 'detached');
});

for (const scenario of ['recover', 'disable', 'create', 'finish'] as const) {
  test('tool progress backoff and final delivery: ' + scenario, async (t) => {
    const f = fixture();
    t.after(() => f.cleanup());
    const message = incoming('tool');
    const s = f.store.create(message.route, 'codex', f.dir);
    let sent = 0,
      updates = 0;
    Object.assign(f.channel, {
      sendToolProgress: async () => {
        sent++;
        if (scenario === 'create') throw Error('unknown');
        return 'card';
      },
      updateToolProgress: async () => {
        updates++;
        if (
          scenario === 'disable' ||
          updates === 1 ||
          (scenario === 'recover' && [2, 4].includes(updates))
        )
          throw Error('temporary');
      },
    });
    const p = new ToolProgress(s, message, f.store, f.channel, async () => assert.fail(), 10);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const tick = async (ms: number) => {
      t.mock.timers.tick(ms);
      await setImmediate();
    };
    p.record({ id: '1', name: 'one', status: 'running' });
    await p.flush();
    p.record({ id: '1', name: 'one', status: 'completed' });
    await p.flush();
    if (scenario === 'recover' || scenario === 'disable') {
      await tick(9);
      assert.equal(updates, 1);
      await tick(1);
      assert.equal(updates, 2);
      await tick(19);
      assert.equal(updates, 2);
      await tick(1);
      assert.equal(updates, 3);
      p.record({ id: '2', name: 'two', status: 'completed' });
      await p.flush();
      await tick(10);
      assert.equal(updates, scenario === 'recover' ? 5 : 3);
    }
    await p.finish('completed');
    await tick(1000);
    assert.equal(sent, 1);
    assert.equal(updates, { create: 0, recover: 6, disable: 3, finish: 2 }[scenario]);
    const failed = scenario === 'disable' || scenario === 'create';
    assert.equal(f.store.eventsByTypes(s.id, ['delivery_error']).length, failed ? 1 : 0);
  });
}

test('script discovery validates entries, respects manager precedence, clips output and rechecks the workspace', async (t) => {
  const dir = workspace(t);
  mkdirSync(join(dir, '.tab-ai'));
  const file = join(dir, '.tab-ai', 'scripts.json');
  writeFileSync(
    file,
    JSON.stringify([
      { name: 'broken', command: [] },
      { name: 'extra', command: ['noop'], extra: true },
      {
        name: 'short',
        command: [
          process.execPath,
          '-e',
          "process.stdout.write('中文');process.stderr.write('abcdef');process.exitCode=7",
        ],
      },
    ]),
  );
  writeFileSync(
    join(dir, 'package.json'),
    JSON.stringify({ scripts: { test: 'x'.repeat(200), bad: false } }),
  );
  writeFileSync(join(dir, 'yarn.lock'), '');
  const { scripts } = await discoverProjectScripts(dir);
  assert.deepEqual(
    scripts.map((s) => s.id),
    ['tab-ai:short', 'pkg:test'],
  );
  assert.deepEqual(scripts[1]?.command, ['yarn', 'run', 'test']);
  assert.equal(scripts[1]?.description?.length, 160);
  const result = await runProjectScript(dir, 'tab-ai:short', { maxOutputBytes: 4 });
  assert.equal(result.ok, false);
  assert.equal(result.exitCode, 7);
  assert.equal(result.truncated, true);
  assert.equal(result.stdout, '中');
  assert.equal(result.stderr, 'abcd');
  writeFileSync(file, '{');
  writeFileSync(join(dir, 'pnpm-lock.yaml'), '');
  writeFileSync(
    join(dir, 'Makefile'),
    Array.from({ length: 100 }, (_, i) => 'target' + i + ':').join('\n'),
  );
  const changed = await discoverProjectScripts(dir);
  assert.equal(changed.scripts.length, 60);
  assert.deepEqual(changed.scripts[0]?.command, ['pnpm', 'run', 'test']);
  await assert.rejects(runProjectScript(dir, 'tab-ai:short'), { status: 404 });
});

test('authenticated scripts API only executes discovered IDs for eligible sessions and strips credentials', async (t) => {
  const { dir, session, store, request } = await dashboard(t);
  const path = '/sessions/' + session.id + '/scripts';
  const run = (scriptId: string) => request(path + '/run', { scriptId });
  mkdirSync(join(dir, '.tab-ai'));
  const previous = process.env.TEST_APP_SECRET;
  process.env.TEST_APP_SECRET = 'must-not-inherit';
  t.after(() => {
    if (previous === undefined) delete process.env.TEST_APP_SECRET;
    else process.env.TEST_APP_SECRET = previous;
  });
  writeFileSync(
    join(dir, '.tab-ai', 'scripts.json'),
    JSON.stringify({
      scripts: [
        {
          id: 'hello',
          name: 'Hello',
          command: [
            process.execPath,
            '-e',
            'console.log(process.env.TEST_APP_SECRET ?? process.argv[1])',
            'literal $HOME',
          ],
        },
      ],
    }),
  );
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ scripts: { build: 'echo build' } }));
  writeFileSync(join(dir, 'Makefile'), '.PHONY: check\nVAR := ignore\ncheck:\ncheck:\n\techo ok\n');
  const response = await request(path);
  assert.equal(response.status, 200);
  const { scripts, sources } = await response.json();
  assert.deepEqual(sources, ['.tab-ai/scripts.json', 'package.json', 'Makefile']);
  assert.deepEqual(
    scripts.map((s: { id: string }) => s.id),
    ['tab-ai:hello', 'pkg:build', 'make:check'],
  );
  assert.deepEqual(scripts[1].command, ['npm', 'run', 'build']);
  assert.deepEqual(scripts[2].command, ['make', 'check']);
  assert.equal((await request('/sessions/missing/scripts')).status, 404);
  assert.equal(
    (await request('/sessions/missing/scripts/run', { scriptId: 'tab-ai:hello' })).status,
    404,
  );
  const unknown = await run('echo command');
  assert.equal(unknown.status, 404);
  assert.deepEqual(await unknown.json(), { error: '未找到对应的工作区脚本' });
  assert.equal(
    (await request(path + '/run', { scriptId: 'tab-ai:hello', command: ['echo'] })).status,
    400,
  );
  const ran = await run('tab-ai:hello');
  assert.equal(ran.status, 200);
  const result = await ran.json();
  assert.equal(result.stdout, 'literal $HOME\n');
  assert.equal(result.exitCode, 0);
  assert.equal(result.signal, null);
  assert.equal(result.ok, true);
  assert.ok(result.durationMs >= 0);
  const audit = store.latestEvent(session.id, 'system')!.text;
  assert.match(audit, /tab-ai:hello/);
  assert.doesNotMatch(audit, /literal/);
  for (const status of ['detached', 'closed'] as const) {
    store.save({ ...session, status });
    assert.equal((await run('tab-ai:hello')).status, 400);
  }
});
