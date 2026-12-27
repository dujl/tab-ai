import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import { assessApproval } from '../src/core/approval-risk.js';
import { Store } from '../src/core/store.js';
import {
  inferTaskJobKind,
  isInitialJob,
  isUserInputJob,
  isUserMessageJob,
  taskJobDelivery,
  type TaskJob,
} from '../src/core/task-model.js';
import { isQueuedMessage } from '../src/core/task-queue.js';
import { fixture, incoming } from './helpers.js';

function openStore(t: TestContext, dir = mkdtempSync(join(tmpdir(), 'tab-ai-e2a-'))) {
  const store = new Store(dir, { recover: false });
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  return store;
}

test('nested atomic writes publish only on outer commit and discard the rolled-back slice', (t) => {
  const store = openStore(t);
  const seen: string[] = [];
  store.onChange((change) => seen.push(change.kind === 'event' ? change.eventType : change.kind));
  const result = store.atomic(() => {
    store.templates.create({ name: 'outer' });
    return store.atomic(() => {
      store.templates.create({ name: 'middle' });
      assert.throws(
        () =>
          store.atomic(() => {
            store.templates.create({ name: 'discard' });
            store.event('s', 'discard', 'inner');
            throw Error('inner rollback');
          }),
        /inner rollback/,
      );
      assert.deepEqual(
        store.templates.list().map((row) => row.name),
        ['middle', 'outer'],
      );
      assert.deepEqual(seen, []);
      return 42;
    });
  });
  assert.equal(result, 42);
  assert.deepEqual(seen, ['state']);
  assert.deepEqual(store.events('s'), []);
  assert.throws(
    () =>
      store.atomic(() => {
        store.templates.create({ name: 'discard outer' });
        store.atomic(() => store.atomic(() => store.event('s', 'discard', 'nested')));
        assert.deepEqual(seen, ['state']);
        throw Error('outer rollback');
      }),
    /outer rollback/,
  );
  assert.deepEqual(
    store.templates.list().map((row) => row.name),
    ['middle', 'outer'],
  );
  assert.deepEqual(store.events('s'), []);
  assert.deepEqual(seen, ['state']);
  store.atomic(() => {
    store.event('s', 'first', 'outer');
    store.atomic(() => store.event('s', 'second', 'nested'));
    assert.deepEqual(seen, ['state']);
  });
  assert.deepEqual(seen, ['state', 'first', 'second']);
});

test('deferred startup preserves in-flight work and recovers it atomically only once', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tab-ai-e2a-'));
  const seed = new Store(dir);
  seed.enableEmptyTaskModel();
  const s = seed.create(incoming('').route, 'codex', dir);
  s.status = 'running';
  seed.usage.begin(s, 'turn', 'turn');
  seed.save(s);
  const stage = seed.stages.get(s.currentStageId!)!;
  stage.transition = {
    key: 'relay',
    fingerprint: 'input',
    phase: 'submitting',
    continueTask: true,
    instructions: '',
    queue: [],
  };
  seed.stages.save(stage);
  seed.approvals.request('request', s.id, 'boundary', assessApproval(s), {});
  seed.approvals.state('request', 'awaiting_human');
  const job = seed.enqueueTask(s.id, s.id + ':initial', 'work');
  job.state = 'running';
  seed.saveTaskJob(job);
  const report = seed.reports.request(s, undefined, 'manual', 'report', 0);
  report.state = 'running';
  seed.reports.save(report);
  seed.startIncoming(seed.acceptIncoming(incoming('message'))!);
  seed.close();

  const store = openStore(t, dir);
  const states = () => ({
    session: store.get(s.id)?.status,
    stage: store.stages.get(stage.id)?.transition?.phase,
    usage: store.usage.get(s.id, 'turn')?.status,
    approval: store.approvals.records(s.id)[0]?.state,
    job: store.taskJobById(job.id)?.state,
    report: store.reports.get(report.id)?.state,
    inbox: store.inbox()[0]?.state,
  });
  const before = states();
  assert.deepEqual(before, {
    session: 'running',
    stage: 'submitting',
    usage: 'running',
    approval: 'awaiting_human',
    job: 'running',
    report: 'running',
    inbox: 'processing',
  });
  const revision = store.writeRevision;
  t.mock.method(
    store,
    'saveTaskJob',
    () => {
      throw Error('job write failed');
    },
    { times: 1 },
  );
  assert.throws(() => store.recover(), /job write failed/);
  assert.deepEqual(states(), before);
  assert.deepEqual(store.events(s.id), []);
  assert.equal(store.writeRevision, revision);

  store.recover();
  const after = states();
  assert.deepEqual(after, {
    session: 'interrupted',
    stage: 'unconfirmed',
    usage: 'interrupted',
    approval: 'interrupted',
    job: 'interrupted',
    report: 'pending',
    inbox: 'interrupted',
  });
  const events = store.events(s.id);
  assert.equal(events.length, 1);
  assert.equal(events[0]?.stageId, stage.id);
  const recovered = store.writeRevision;
  store.recover();
  assert.deepEqual(states(), after);
  assert.deepEqual(store.events(s.id), events);
  assert.equal(store.writeRevision, recovered);
});

async function taskPair(t: TestContext) {
  const f = fixture();
  t.after(f.cleanup);
  f.config.maxConcurrentRuns = 0;
  const root = await f.manager.createDashboardTask({
    key: 'root',
    title: 'Root',
    objective: 'Review work',
    start: true,
  });
  const tasks = f.manager.tasks;
  const child = await tasks.createChild(root.sessionId!, {
    key: 'child',
    title: 'Child',
    objective: 'Work',
    criteria: 'Checked',
    start: false,
  });
  return { ...f, tasks, child, parent: f.store.taskRecord(root.taskId!)! };
}

const result = { summary: 'Done', artifacts: [], checks: ['checked'], issues: [] };

test('scheduler persists job kinds and deliveries, and pre-upgrade rows infer the same metadata', async (t) => {
  const { store, tasks, parent, child } = await taskPair(t);
  tasks.enqueueUser(parent.sessionId!, 'Details', 'msg:initial');
  const progress = tasks.progress(child.sessionId!, 'Started', true);
  const submitted = tasks.report(child.sessionId!, result);
  tasks.sendReport(child.sessionId!);
  const jobs = store.taskJobsByTask(parent.id);
  assert.deepEqual(
    jobs.map((j) => j.kind),
    ['initial', 'user', 'progress', 'report'],
  );
  assert.deepEqual(jobs[2]?.delivery, {
    childId: child.id,
    kind: 'progress',
    version: String(progress.progress!.at),
  });
  assert.deepEqual(jobs[3]?.delivery, {
    childId: child.id,
    kind: 'report',
    version: String(submitted.revision),
  });
  for (const job of jobs) {
    const legacy = { ...job };
    delete legacy.kind;
    delete legacy.delivery;
    store.saveTaskJob(legacy);
    const row = store.taskJobById(job.id)!;
    assert.equal(row.kind, undefined);
    assert.equal(row.delivery, undefined);
    assert.equal(inferTaskJobKind(row), job.kind);
    assert.deepEqual(taskJobDelivery(row), job.delivery);
  }
  tasks.sendReport(child.sessionId!);
  assert.equal(store.taskJobsByTask(parent.id).length, jobs.length);
});

test('an automatic legacy report does not consume a user-requested delivery', async (t) => {
  const { store, tasks, parent, child } = await taskPair(t);
  const { revision } = tasks.report(child.sessionId!, result);
  const previous = store.enqueueTask(parent.id, `${child.id}:report:${revision}`, 'old');
  previous.state = 'done';
  delete previous.kind;
  delete previous.delivery;
  store.saveTaskJob(previous);
  tasks.sendReport(child.sessionId!);
  const requested = store.taskJobsByTask(parent.id).filter((job) => job.parentReport);
  assert.equal(requested.length, 1);
  assert.equal(requested[0]?.key, `${child.id}:report:${revision}:requested`);
});

test('typed metadata takes precedence and legacy input, retry and control keys remain distinct', () => {
  const job: TaskJob = {
    taskId: 't',
    id: 'j',
    key: 't:user:initial',
    text: '',
    state: 'pending',
    at: 1,
  };
  const childId = '11111111-2222-3333-4444-555555555555';
  assert.ok(isUserMessageJob(job));
  assert.ok(!isInitialJob(job));
  assert.ok(isInitialJob({ ...job, kind: 'initial' }));
  assert.ok(isUserInputJob({ ...job, kind: 'resume' }));
  assert.ok(!isQueuedMessage({ ...job, kind: 'resume' }));
  assert.ok(isQueuedMessage({ ...job, key: 'opaque', kind: 'user' }));
  const delivery = { childId, kind: 'report' as const, version: '3' };
  assert.deepEqual(taskJobDelivery({ ...job, delivery }), delivery);
  assert.deepEqual(taskJobDelivery({ ...job, key: childId + ':failure:old' }), {
    childId,
    kind: 'failure',
    version: 'old',
  });
  assert.deepEqual(taskJobDelivery({ ...job, key: childId + ':report:3:requested-2' }), delivery);
  for (const [key, kind] of [
    ['t:resume:1', 'resume'],
    ['t:rework:2', 'rework'],
    ['t:questions:batch', 'question'],
    ['t:after-acceptance:hash:0', 'advancement'],
    ['t:recovery:1', 'other'],
    [childId + ':acceptance:2:report:stage:0:retry:1', 'acceptance'],
    [childId + ':control:error:input:1', 'control'],
  ] as const)
    assert.equal(inferTaskJobKind({ ...job, key }), kind);
});

test('acceptance validates the current delivery, waits for child work and cancels stale revisions', async (t) => {
  const { config, tasks, store, child, parent } = await taskPair(t);
  config.taskAcceptance = { enabled: true };
  const submitted = tasks.report(child.sessionId!, result);
  const report = store.reports.task(child.id, submitted.revision)!;
  report.state = 'ready';
  store.reports.save(report);
  tasks.acceptance.sync();
  const job = store.taskJobById(store.taskRecord(child.id)!.acceptance!.jobId!)!;
  assert.equal(job.kind, 'acceptance');
  const validate = () => tasks.acceptance.validate(job, parent, store.get(parent.sessionId!)!);
  assert.deepEqual(validate(), { status: 'ok' });
  const pending = store.enqueueTask(child.id, 'pending', 'work');
  const wait = validate();
  assert.equal(wait.status, 'wait');
  assert.ok(wait.reason);
  pending.state = 'cancelled';
  store.saveTaskJob(pending);
  submitted.revision++;
  store.saveTask(submitted);
  const cancel = validate();
  assert.equal(cancel.status, 'cancel');
  assert.ok(cancel.reason);
});
