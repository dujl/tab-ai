import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { BlobStore, MAX_INLINE_TOOL_CHARS } from '../src/core/blob-store.js';
import { ToolProgress } from '../src/core/tool-progress.js';
import { storedToolActivity } from '../src/core/tool-privacy.js';
import { Store } from '../src/core/store.js';
import { assessApproval } from '../src/core/approval-risk.js';
import { fixture, incoming } from './helpers.js';

function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'tab-maintenance-'));
  const store = new Store(dir);
  const db = new DatabaseSync(join(dir, 'state.sqlite'));
  t.after(() => {
    db.close();
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return { dir, store, db };
}
const blobFile = (dir: string, ref: string) => join(dir, 'blobs', ref.slice(0, 2), ref + '.txt');

test('blobs are private, content addressed, deduplicated and pruned by mtime', (t) => {
  const { dir } = setup(t);
  const blobs = new BlobStore(dir);
  const text = '命令输出'.repeat(8000);
  const item = blobs.put(text);
  assert.equal(item.ref, createHash('sha256').update(text).digest('hex'));
  assert.equal(item.bytes, Buffer.byteLength(text));
  assert.deepEqual(blobs.put(text), item);
  assert.equal(blobs.get(item.ref), text);
  assert.deepEqual(blobs.stats(), { files: 1, bytes: item.bytes });
  const path = blobFile(dir, item.ref);
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.equal(statSync(join(path, '..')).mode & 0o777, 0o700);
  for (const ref of ['../state.sqlite', item.ref.toUpperCase(), item.ref + '0', '0'.repeat(64)])
    assert.equal(blobs.get(ref), undefined);
  const fake = item.ref.slice(0, 2) + '0'.repeat(62);
  symlinkSync(path, blobFile(dir, fake));
  assert.equal(blobs.get(fake), undefined);
  utimesSync(path, 1, 1);
  const keep = blobs.put('new');
  assert.deepEqual(blobs.prune(Date.now() - 86400_000), {
    removedFiles: 1,
    freedBytes: item.bytes,
  });
  assert.equal(blobs.get(item.ref), undefined);
  assert.equal(blobs.get(keep.ref), 'new');
});

test('one row per input, tool and usage per run, with redacted external payloads and stable IDs', async (t) => {
  const f = fixture();
  t.after(() => f.cleanup());
  const large = 'x'.repeat(MAX_INLINE_TOOL_CHARS + 100);
  const firstIds = new Map<string, number>();
  f.agent.handler = async ({ hooks, session, text }) => {
    const latest = (type: string) => f.store.latestEvent(session.id, type)!;
    firstIds.set('agent_input', latest('agent_input').id);
    hooks.nativeId('native');
    hooks.input?.({ text });
    hooks.inputAccepted?.({ evidence: 'accepted' });
    const tool = { id: 'one', name: 'read' };
    hooks.tool?.({ ...tool, status: 'running', input: large });
    for (const kind of ['tool', 'agent_tool']) firstIds.set(kind, latest(kind).id);
    hooks.tool?.({ ...tool, status: 'waiting' });
    hooks.tool?.({ ...tool, status: 'completed', output: 'password=private-value\n' + large });
    for (let i = 1; i <= 12; i++) {
      hooks.usage?.({ source: 'codex', contextTokens: i });
      if (i === 1) firstIds.set('usage', latest('usage').id);
    }
    hooks.text('done');
  };
  for (let turn = 1; turn <= 2; turn++) {
    await f.manager.receive(incoming('go'));
    await f.manager.idle();
    const session = f.store.current(incoming('').route)!;
    const rows = f.store.events(session.id);
    const last = (type: string) => JSON.parse(f.store.latestEvent(session.id, type)!.text);
    for (const type of ['agent_input', 'agent_tool', 'tool', 'usage']) {
      const events = rows.filter((e) => e.type === type);
      assert.equal(events.length, turn, type);
      assert.equal(events.at(-1)!.id, firstIds.get(type));
      assert.equal(events.at(-1)!.stageId, session.currentStageId);
    }
    assert.equal(last('agent_input').status, 'submitted');
    assert.equal(last('usage').contextTokens, 12);
    assert.equal(last('tool').status, 'completed');
    const stored = last('agent_tool');
    assert.equal(stored.status, 'completed');
    assert.equal(
      stored.input,
      large.slice(0, MAX_INLINE_TOOL_CHARS) + '\n…内容已截断（完整输出已外置）',
    );
    assert.ok(stored.output.length < MAX_INLINE_TOOL_CHARS + 30);
    assert.equal(f.store.blobs.get(stored.inputBlob.ref), large);
    const expected = 'password=[已脱敏]\n' + large;
    assert.equal(f.store.blobs.get(stored.outputBlob.ref), expected);
    assert.equal(stored.outputBlob.bytes, Buffer.byteLength(expected));
    assert.equal(f.store.blobs.stats().files, 2);
    assert.ok(!JSON.stringify(rows).includes('private-value'));
    assert.equal(
      JSON.parse(f.store.transcriptEvents(session.id).find((e) => e.type === 'agent_tool')!.text)
        .output,
      expected,
    );
  }
});

test('tool previews keep the exact inline boundary and progress finalization updates the existing row', async (t) => {
  const { dir, store } = setup(t);
  const message = incoming('work');
  const session = store.create(message.route, 'codex', dir);
  const tool = { id: 'missing-result', name: 'cmd', status: 'running' as const };
  const output = 'a'.repeat(MAX_INLINE_TOOL_CHARS);
  const stored = storedToolActivity({ ...tool, output }, store.blobs);
  assert.equal(stored.output, output);
  assert.equal(stored.outputBlob, undefined);
  assert.equal(store.blobs.stats().files, 0);
  for (const outcome of ['completed', 'interrupted'] as const) {
    const progress = new ToolProgress(session, message, store, undefined, async () => {});
    progress.record(tool);
    const before = store.latestEvent(session.id, 'tool')!;
    await progress.finish(outcome);
    const after = store.latestEvent(session.id, 'tool')!;
    assert.equal(after.id, before.id);
    assert.equal(
      JSON.parse(after.text).status,
      outcome === 'completed' ? 'unknown' : 'interrupted',
    );
  }
  assert.equal(store.events(session.id).length, 2);
});

test('saving usage alone skips interactive task synchronization, renames still propagate', (t) => {
  const { dir, store, db } = setup(t);
  store.enableEmptyTaskModel();
  const session = store.create(incoming('').route, 'codex', dir);
  db.exec(`CREATE TRIGGER detect_task_update BEFORE UPDATE ON task_records
    BEGIN SELECT RAISE(ABORT,'unexpected task update'); END;`);
  session.tokenUsage = {
    nativeId: 'test',
    at: Date.now(),
    value: { source: 'codex', contextTokens: 12 },
  };
  store.save(session);
  db.exec('DROP TRIGGER detect_task_update');
  session.title = 'rename';
  store.save(session);
  assert.equal(store.taskRecord(session.id)?.title, 'rename');
});

test('stage cache follows saves and rolls back with the transaction without full session reads on event', (t) => {
  const { store, dir } = setup(t);
  const session = store.create(incoming('').route, 'codex', dir);
  session.nativeId = 'one';
  store.save(session);
  const original = session.currentStageId;
  assert.throws(
    () =>
      store.atomic(() => {
        delete session.nativeId;
        store.save(session);
        assert.notEqual(session.currentStageId, original);
        assert.equal(store.event(session.id, 'activity', 'test').stageId, session.currentStageId);
        throw Error('rollback');
      }),
    /rollback/,
  );
  const get = t.mock.method(store, 'get');
  for (let i = 0; i < 3; i++)
    assert.equal(store.event(session.id, 'activity', 'a').stageId, original);
  assert.equal(get.mock.callCount(), 0);
});

test('query planner selects the six maintenance indexes', (t) => {
  const { db } = setup(t);
  for (const [name, query] of Object.entries({
    task_records_root: "task_records WHERE root_id='root'",
    task_records_parent: "task_records WHERE parent_id='parent'",
    task_jobs_task_state: "task_jobs WHERE task_id='a' AND state='pending' ORDER BY at",
    events_session_stage_type:
      "events WHERE session_id='s' AND stage_id='st' AND type='user' ORDER BY id",
    approval_scopes_run: "approval_scopes WHERE run_id='r'",
    approval_requests_session_state: "approval_requests WHERE session_id='s' AND state='decided'",
  })) {
    const plan = db.prepare('EXPLAIN QUERY PLAN SELECT * FROM ' + query).all();
    assert.ok(
      plan.some((row) => String(row.detail).includes(name)),
      JSON.stringify(plan),
    );
  }
});

test('approval receipts are scoped to decisions, run, stage, request and native identity', (t) => {
  const { store, dir } = setup(t);
  const session = store.create(incoming('').route, 'codex', dir);
  const a = store.approvals;
  for (const id of ['first', 'second', 'other', 'pending', 'legacy']) {
    a.request(id, session.id, 'boundary', assessApproval(session), {
      toolId: 'tool',
      nativeRequestId: id,
      stageId: id === 'legacy' ? undefined : 'stage',
      runId: id === 'other' ? 'other' : 'run',
      nativeId: 'native',
    });
    if (id !== 'pending') a.decide(id, { allow: true });
  }
  const state = (id: string) => a.records(session.id).find((r) => r.id === id)!.state;
  a.markNativeAcceptedByRequest(session.id, 'stage', 'run', 'first', {
    nativeId: 'other',
    state: 'native_accepted',
  });
  assert.equal(state('first'), 'decided');
  a.markNativeAcceptedByRequest(session.id, 'stage', 'run', 'first', {
    nativeId: 'native',
    state: 'native_submitted',
  });
  assert.equal(state('first'), 'native_submitted');
  a.markNativeAcceptedByRequest(session.id, 'stage', 'run', 'first');
  assert.equal(state('first'), 'native_accepted');
  assert.equal(state('second'), 'decided');
  a.markNativeAcceptedByTool(session.id, 'stage', 'run', 'tool');
  assert.equal(state('second'), 'native_accepted');
  assert.equal(state('pending'), 'evaluating');
  assert.equal(state('other'), 'decided');
  assert.equal(state('legacy'), 'decided');
  a.markNativeAcceptedByTool(session.id, undefined, 'run', 'tool');
  assert.equal(state('legacy'), 'native_accepted');
});

test('prune previews match applied counts, retain visible events and active work, backup and compact are consistent', (t) => {
  const { store, dir, db } = setup(t);
  const closed = store.create(incoming('').route, 'codex', dir);
  closed.status = 'closed';
  store.save(closed);
  const live = store.create(incoming('', 'alice', 'live').route, 'codex', dir);
  live.status = 'running';
  store.save(live);
  const visible = ['user', 'assistant', 'response', 'task_progress', 'agent_input'];
  for (const type of [...visible, 'usage', 'activity', 'turn_warning', 'delivery_error', 'tool'])
    store.event(closed.id, type, '测试');
  const shared = store.blobs.put('shared');
  const old = store.blobs.put('old');
  for (const blob of [shared, old]) utimesSync(blobFile(dir, blob.ref), 1, 1);
  store.event(
    closed.id,
    'agent_tool',
    JSON.stringify({ inputBlob: shared, outputBlob: old, output: 'x'.repeat(1_000_000) }),
  );
  store.event(live.id, 'agent_tool', JSON.stringify({ inputBlob: shared }));
  store.event(live.id, 'tool', '{}');
  db.exec('UPDATE events SET at=1');
  store.event(closed.id, 'usage', 'fresh');
  store.event(closed.id, 'tool', 'fresh');
  for (const state of ['running', 'pending', 'cancelled', 'done'] as const) {
    const job = store.enqueueTask('task', state, 'job');
    store.saveTaskJob({ ...job, state });
  }
  db.exec('UPDATE task_jobs SET at=1');
  const fresh = store.enqueueTask('task', 'fresh', 'job');
  store.saveTaskJob({ ...fresh, state: 'done' });
  db.exec(`
    INSERT INTO approval_grants VALUES
      ('expired','s','b','c',1,0,'{}'), ('revoked','s','b','c',9999999999999,1,'{}'),
      ('keep','s','b','c',9999999999999,0,'{}');
    INSERT INTO approval_scopes VALUES
      ('expired','r','k','l',NULL), ('revoked','r','k','l',NULL),
      ('keep','r','k','l',NULL), ('orphan','r','k','l',NULL);
  `);
  const before = store.dbStats();
  assert.ok(before.dbBytes > 0 && before.walBytes > 0 && before.pageCount > 0);
  assert.equal(before.events.find((e) => e.type === 'user')!.bytes, Buffer.byteLength('测试'));
  assert.equal(before.tableRows.task_jobs, 5);
  assert.throws(() => store.prune({ olderThanDays: 0 }));
  const preview = store.prune({ dryRun: true });
  assert.deepEqual(store.dbStats().tableRows, before.tableRows);
  const planned = store.pruneBlobs(preview);
  assert.equal(planned.removedFiles, 1);
  assert.equal(store.blobs.stats().files, 2);
  const backup = store.backupTo(join(dir, "backup's.sqlite"));
  assert.equal(statSync(backup.file).mode & 0o777, 0o600);
  assert.throws(() => store.backupTo(backup.file), /EEXIST/);
  const result = store.prune({});
  for (const [key, n] of Object.entries({
    taskJobs: 2,
    noiseEvents: 4,
    toolEvents: 2,
    approvalGrants: 2,
    approvalScopes: 3,
  })) {
    assert.equal(preview[key as keyof typeof preview], n);
    assert.equal(result[key as keyof typeof result], n);
  }
  assert.deepEqual(store.pruneBlobs(result), planned);
  assert.equal(store.blobs.get(shared.ref), 'shared');
  assert.equal(store.blobs.get(old.ref), undefined);
  assert.deepEqual(
    store.events(closed.id).map((e) => e.type),
    [...visible, 'usage', 'tool'],
  );
  assert.deepEqual(
    store.events(live.id).map((e) => e.type),
    ['agent_tool', 'tool'],
  );
  assert.deepEqual(
    store.taskJobs().map((j) => j.key),
    ['running', 'pending', 'fresh'],
  );
  assert.equal(store.dbStats().tableRows.approval_scopes, 1);
  assert.equal(store.dbStats().freePages > 0, true);
  const sizes = store.compact();
  assert.ok(sizes.afterBytes < sizes.beforeBytes);
  assert.equal(store.get(live.id)!.status, 'running');
  const copy = new DatabaseSync(backup.file, { readOnly: true });
  try {
    assert.equal(copy.prepare('PRAGMA integrity_check').get()!.integrity_check, 'ok');
    assert.equal(
      copy.prepare('SELECT count(*) AS n FROM events').get()!.n,
      before.tableRows.events,
    );
  } finally {
    copy.close();
  }
});

test('db CLI can inspect and back up a live database without recovery and requires the service lock for vacuum', (t) => {
  const { store, dir, db } = setup(t);
  const config = join(dir, 'config.json');
  writeFileSync(
    config,
    JSON.stringify({ dataDir: dir, workspaces: { default: dir }, channels: [] }),
  );
  const session = store.create(incoming('').route, 'codex', dir);
  session.status = 'running';
  store.save(session);
  const job = store.enqueueTask('task', 'key', 'body');
  store.saveTaskJob({ ...job, state: 'running' });
  const blob = store.blobs.put('orphan');
  utimesSync(blobFile(dir, blob.ref), 1, 1);
  db.exec('UPDATE task_jobs SET at=1');
  const run = (...args: string[]) =>
    JSON.parse(
      execFileSync(
        process.execPath,
        ['--import', 'tsx', 'src/cli.ts', '--config', config, 'db', ...args],
        { encoding: 'utf8', stdio: 'pipe' },
      ),
    );
  writeFileSync(join(dir, 'daemon.lock'), String(process.pid));
  assert.equal(run('stats').tableRows.sessions, 1);
  assert.equal(run('prune', '--days', '2', '--dry-run').blobs.removedFiles, 1);
  assert.equal(store.blobs.get(blob.ref), 'orphan');
  assert.equal(run('prune').blobs.removedFiles, 1);
  assert.equal(store.blobs.get(blob.ref), undefined);
  assert.match(run('backup').file, /backups[/\\]manual-\d+\.sqlite$/);
  assert.throws(() => run('vacuum'), /实例运行中/);
  rmSync(join(dir, 'daemon.lock'));
  assert.ok(run('vacuum').afterBytes > 0);
  assert.equal(store.get(session.id)!.status, 'running');
  assert.equal(store.taskJobByKey('key')!.state, 'running');
});
