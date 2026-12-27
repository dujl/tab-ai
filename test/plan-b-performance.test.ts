import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { storedToolActivity } from '../src/core/tool-privacy.js';
import { createDashboard } from '../src/web/server.js';
import { fixture, incoming } from './helpers.js';

async function dashboard(t: TestContext) {
  const f = fixture();
  const session = f.store.create(incoming('').route, 'codex', f.dir);
  const server = createDashboard(f.manager, 'token');
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await f.cleanup();
  });
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/api';
  const get = (path: string, headers: Record<string, string> = {}) =>
    fetch(base + path, { headers: { Authorization: 'Bearer token', ...headers } });
  return { ...f, session, get };
}

test('targeted task, job and event queries preserve order and use the corresponding indexes', async (t) => {
  const f = fixture();
  const { store } = f;
  const db = new DatabaseSync(join(f.config.dataDir, 'state.sqlite'));
  t.after(async () => {
    db.close();
    await f.cleanup();
  });
  const session = store.create(incoming('').route, 'codex', f.dir);
  const root = await f.manager.createTask({
    sourceSessionId: session.id,
    key: 'root',
    title: 'root',
    objective: 'work',
    workspace: f.dir,
  });
  const child = { ...root, id: 'child', key: 'child', parentId: root.id, sessionId: undefined };
  store.saveTask(child);
  assert.deepEqual(
    store.taskRecordsByParent(root.id).map((t) => t.id),
    ['child'],
  );
  assert.deepEqual(
    store.taskRecordsByRoot(root.id).map((t) => t.id),
    [root.id, 'child'],
  );
  const one = store.enqueueTask('child', 'one', '1'),
    two = store.enqueueTask('child', 'two', '2');
  one.state = 'done';
  store.saveTaskJob(one);
  assert.deepEqual(store.taskJobById(one.id), one);
  assert.equal(store.taskJobById('absent'), undefined);
  assert.deepEqual(store.taskJobsByTask('child'), [one, two]);
  assert.deepEqual(store.taskJobsByTask('child', ['held', 'pending']), [two]);
  assert.deepEqual(store.taskJobsByTask('child', []), []);
  assert.deepEqual(
    store.activeTaskJobs().filter((j) => j.taskId === 'child'),
    [two],
  );
  const a = store.event(session.id, 'error', 'a');
  store.event(session.id, 'system', 'skip');
  const b = store.event(session.id, 'agent_run', 'b');
  const c = store.event(session.id, 'error', 'c');
  const types = ['agent_run', 'error'];
  assert.deepEqual(
    store.eventsByTypes(session.id, types, { afterId: a.id, beforeId: c.id }).map((e) => e.id),
    [b.id],
  );
  assert.deepEqual(
    store.eventsByTypes(session.id, types, { limit: 2 }).map((e) => e.id),
    [b.id, c.id],
  );
  store.transcriptEvents(session.id, undefined, 120, session.currentStageId, {
    after: a.id,
    updatedAfter: 0,
    minId: a.id,
  });
  // Explain the exact prepared statements used by the methods above.
  const queries = [...store['stmts'].keys()];
  for (const [fragment, index] of [
    ['FROM task_records WHERE parent_id=?', 'task_records_parent'],
    ['FROM task_records WHERE root_id=? ORDER', 'task_records_root'],
    ['FROM task_jobs WHERE task_id=? AND state IN', 'task_jobs_task_state'],
    ["FROM task_jobs WHERE state IN ('pending','running','held')", 'task_jobs_pending'],
    ['AND type IN (?,?) AND id>?', 'events_session_type'],
    ['AND stage_id=? AND type IN', 'events_session_stage_type'],
  ] as const) {
    const sql = queries.find((statement) => statement.includes(fragment));
    assert.ok(sql, fragment);
    const plan = db
      .prepare('EXPLAIN QUERY PLAN ' + sql)
      .all()
      .map((r) => r.detail)
      .join(' ');
    assert.ok(plan.includes(index), plan);
  }
});

test('state reuses one projection across gzip and identity, observes writes and in-memory changes', async (t) => {
  const { store, session, manager, get } = await dashboard(t);
  store.event(session.id, 'user', 'hello');
  store.event(session.id, 'decision', '{}');
  store.event(session.id, 'decision', '{"automatic":true}');
  store.event(session.id, 'agent_tool', '{}');
  const other = store.create({ ...session.route, thread: 'other' }, 'codex', session.workspace);
  store.event(other.id, 'decision', 'legacy');
  const progress = store.progressBySession();
  for (const s of [session, other])
    assert.equal(progress.get(s.id)?.stamp, store.lastProgressAt(s.id));
  const list = t.mock.method(store, 'list'),
    tasks = t.mock.method(store, 'taskRecords'),
    catalog = t.mock.method(manager, 'taskCatalog');
  const first = await get('/state', { 'Accept-Encoding': 'gzip' });
  assert.equal(first.headers.get('content-encoding'), 'gzip');
  assert.equal(first.headers.get('vary'), 'Accept-Encoding');
  const raw = await first.text(),
    etag = first.headers.get('etag')!;
  assert.equal(etag, '"' + createHash('sha256').update(raw).digest('hex') + '"');
  const conditional = { 'If-None-Match': etag };
  const unchanged = await get('/state', conditional);
  assert.equal(unchanged.status, 304);
  assert.equal(await unchanged.text(), '');
  const identity = await get('/state', { 'Accept-Encoding': 'gzip;q=0' });
  assert.equal(identity.headers.get('content-encoding'), null);
  assert.equal(await identity.text(), raw);
  for (const method of [list, tasks, catalog]) assert.equal(method.mock.callCount(), 1);
  manager.channelStates.set('test-lark', { state: 'ready', at: Date.now(), detail: 'ready' });
  assert.equal((await get('/state', conditional)).status, 200);
  session.title = 'changed';
  store.save(session);
  const changed = await get('/state', conditional);
  assert.equal(changed.status, 200);
  assert.match(await changed.text(), /changed/);
  const stage = store.stages.list(session.id)[0]!;
  const report = store.reports.request(session, undefined, 'manual', 'manual', 0);
  for (const write of [
    () => store.stages.save(stage),
    () => store.reports.save(report),
    () => store.approvals.setPaused(session.id, true),
    () => store.atomic(() => {}),
  ]) {
    const revision = store.revision;
    write();
    assert.ok(store.revision > revision);
  }
});

test('transcript returns additions and same-id changes within the loaded stage window', async (t) => {
  const { session, store, get } = await dashboard(t);
  const path = '/sessions/' + session.id + '/transcript';
  const old = store.event(session.id, 'agent_tool', '{}');
  const input = store.event(session.id, 'agent_input', '{"status":"sending"}');
  const tool = store.event(session.id, 'agent_tool', '{"status":"running"}');
  const initial = (await (await get(path)).json()) as any;
  const query = (id: number, at: number) =>
    path +
    '?stage=' +
    session.currentStageId +
    '&after=' +
    id +
    '&updatedAfter=' +
    at +
    '&minId=' +
    input.id;
  store.updateEvent(old.id, 'outside');
  store.updateEvent(input.id, '{"status":"submitted"}');
  store.updateEvent(tool.id, '{"status":"completed"}');
  const addition = store.event(session.id, 'assistant', 'done');
  const page = (await (await get(query(tool.id, initial.maxAt))).json()) as any;
  assert.deepEqual(
    page.events.map((e) => e.id),
    [input.id, tool.id, addition.id],
  );
  assert.deepEqual(
    page.events.slice(0, 2).map((e) => JSON.parse(e.text).status),
    ['submitted', 'completed'],
  );
  assert.equal(page.maxAt, Math.max(...page.events.map((e) => e.at)));
  assert.deepEqual(((await (await get(query(addition.id, page.maxAt))).json()) as any).events, []);
  const older = (await (await get(query(tool.id, 0) + '&before=' + input.id)).json()) as any;
  assert.deepEqual(
    older.events.map((e) => e.id),
    [old.id],
  );
  for (const q of ['after=0', 'after=2&updatedAfter=-1', 'after=2&minId=0'])
    assert.equal((await get(path + '?' + q)).status, 400);
  for (let i = 0; i < 241; i++) store.event(session.id, 'assistant', String(i));
  const full = (await (await get(query(addition.id, page.maxAt))).json()) as any;
  assert.equal(full.events.length, 240);
  assert.equal(full.events[239].text, '239');
});

test('transcript restores small external fields without reading oversized blobs', async (t) => {
  const { session, store, get } = await dashboard(t);
  const input = 'a'.repeat(18000),
    output = 'b'.repeat(300000);
  const tool = storedToolActivity(
    { id: 'one', name: 'example', status: 'completed', input, output },
    store.blobs,
  );
  store.event(session.id, 'agent_tool', JSON.stringify(tool));
  const read = t.mock.method(store.blobs, 'get');
  const page = (await (await get('/sessions/' + session.id + '/transcript')).json()) as any;
  const result = JSON.parse(page.events.at(-1).text);
  assert.equal(result.input, input);
  assert.equal(result.output, tool.output);
  assert.ok(result.output.length < 16500);
  assert.equal(result.outputBlob.bytes, output.length);
  assert.equal(read.mock.callCount(), 1);
});
