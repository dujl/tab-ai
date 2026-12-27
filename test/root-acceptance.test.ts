import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, incoming, until } from './helpers.js';
import { createDashboard } from '../src/web/server.js';
import { Store } from '../src/core/store.js';
import { taskDisplayState } from '../src/web/public/workbench.js';
import { isHistory, workRoots } from '../src/web/public/work-navigation.js';
import { buildSessionTree, taskInbox } from '../src/web/public/dashboard.js';

const result = { summary: '已交付，等待用户验收', artifacts: [], checks: ['15/15'], issues: [] };
function delivered(f: ReturnType<typeof fixture>) {
  const session = f.store.create(incoming('').route, 'codex', f.dir);
  f.manager.tasks.adoptSession(session.id);
  return f.manager.tasks.report(session.id, result);
}
test('closed conversations appear in history without accepting delivery or hiding pending review', async () => {
  const f = fixture();
  try {
    const t = delivered(f);
    assert.equal(f.manager.taskCatalog().find((n) => n.taskId === t.id)?.goalState, 'user_review');
    assert.equal(f.store.reports.task(t.id, 1)?.outcome, 'submitted');
    assert.match(f.manager.tasks.describe(t), /待用户验收/);
    const tree = buildSessionTree({ tasks: [t], sessions: f.store.list() });
    const n = tree.roots[0];
    // The static UI may be reading a pre-upgrade server.
    n.record = { goalState: 'completed' };
    assert.equal(taskDisplayState(n), 'attention');
    assert.equal(isHistory(n), false);
    assert.equal(workRoots(tree, new Set(), '').length, 1);
    assert.deepEqual(
      taskInbox(tree).attention.map((entry: { label: string; tab: string }) => [
        entry.label,
        entry.tab,
      ]),
      [['待你验收', 'results']],
    );
    f.manager.closeSession(t.sessionId!);
    n.session = f.store.get(t.sessionId!);
    assert.equal(isHistory(n), true);
    assert.equal(workRoots(tree, new Set(), '').length, 1);
    assert.equal(taskInbox(tree).attention[0]?.label, '待你验收');
    assert.equal(f.store.taskRecord(t.id)?.userAcceptance, undefined);
    assert.equal(
      isHistory({ ...n, session: { status: 'idle' }, task: { ...t, state: 'cancelled' } }),
      true,
    );
    assert.equal(
      isHistory({
        ...n,
        session: { status: 'idle' },
        task: { ...t, userAcceptance: { revision: 2 } },
      }),
      false,
    );
    assert.equal(isHistory({ ...n, task: { ...t, parentId: 'parent' } }), true);
    assert.equal(f.agent.inputs.length, 0);
  } finally {
    await f.cleanup();
  }
});
test('authenticated review is revision-bound, durable and idempotent. Follow-up and rework both reopen it', async () => {
  const f = fixture(),
    server = createDashboard(f.manager, 'secret');
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const t = delivered(f);
    const target =
      'http://127.0.0.1:' +
      (server.address() as { port: number }).port +
      '/api/tasks/' +
      t.id +
      '/accept';
    const accept = (revision: number, token = 'secret') =>
      fetch(target, {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ revision }),
      });
    const rework = (reviewRevision: number, text = '补充检查') =>
      fetch(
        'http://127.0.0.1:' +
          (server.address() as { port: number }).port +
          '/api/sessions/' +
          t.sessionId +
          '/messages',
        {
          method: 'POST',
          headers: { Authorization: 'Bearer secret', 'Content-Type': 'application/json' },
          body: JSON.stringify({ text, reviewRevision }),
        },
      );
    assert.equal((await rework(2)).status, 400);
    assert.equal((await rework(1, '追问：可以吗？')).status, 400);
    assert.equal((await accept(1, 'invalid')).status, 401);
    assert.equal((await accept(2)).status, 400);
    assert.equal(f.store.taskRecord(t.id)?.userAcceptance, undefined);
    assert.ok((await accept(1)).ok);
    assert.ok((await accept(1)).ok);
    assert.equal(
      f.store.events(t.sessionId!).filter((e) => e.type === 'task_user_accepted').length,
      1,
    );
    assert.equal((await rework(1)).status, 400);
    assert.equal(f.store.reports.task(t.id, 1)?.outcome, 'completed');
    assert.equal(f.manager.taskCatalog().find((n) => n.taskId === t.id)?.goalState, 'completed');
    assert.equal(isHistory({ task: f.store.taskRecord(t.id) }), true);
    const tree = buildSessionTree({ tasks: f.store.taskRecords(), sessions: f.store.list() });
    assert.equal(taskInbox(tree).attention.length, 0);
    assert.equal(workRoots(tree, new Set(), '').length, 0);
    assert.equal(f.agent.inputs.length, 0);
    const followup = await fetch(
      'http://127.0.0.1:' +
        (server.address() as { port: number }).port +
        '/api/sessions/' +
        t.sessionId +
        '/messages',
      {
        method: 'POST',
        headers: { Authorization: 'Bearer secret', 'Content-Type': 'application/json' },
        body: JSON.stringify({ text: '追问：用了哪些用例？' }),
      },
    );
    assert.ok(followup.ok);
    await until(() => f.agent.inputs.length === 1);
    await f.manager.idle();
    assert.equal(f.store.taskRecord(t.id)?.state, 'waiting');
    assert.equal(f.store.taskRecord(t.id)?.userAcceptance, undefined);
    assert.equal(isHistory({ task: f.store.taskRecord(t.id) }), false);
    assert.equal((await accept(1)).status, 400);
    assert.equal(f.store.reports.task(t.id, 1)?.outcome, 'completed');
    const reopened = new Store(f.config.dataDir);
    try {
      assert.equal(reopened.taskRecord(t.id)?.userAcceptance, undefined);
      assert.equal(reopened.taskRecord(t.id)?.state, 'waiting');
    } finally {
      reopened.close();
    }
    f.manager.submit(t.sessionId!, '返工并补齐验收条件');
    await until(
      () =>
        f.store.taskJobsByTask(t.id, ['pending', 'running']).length === 0 &&
        f.store.taskRecord(t.id)?.state === 'waiting',
    );
    await f.manager.idle();
    assert.equal(f.store.taskRecord(t.id)?.userAcceptance, undefined);
    const next = f.manager.tasks.report(t.sessionId!, result);
    assert.equal((await accept(1)).status, 400);
    assert.equal(isHistory({ task: next }), false);
    assert.equal(f.manager.taskCatalog().find((n) => n.taskId === t.id)?.goalState, 'user_review');
    assert.ok((await accept(next.revision)).ok);
  } finally {
    server.closeAllConnections();
    await new Promise<void>((r) => server.close(() => r()));
    await f.cleanup();
  }
});
test('only the owning chat user can accept a specific version. Children remain under parent review', async () => {
  const f = fixture();
  try {
    const t = delivered(f);
    const cmd = '/tab task-accept ' + t.id + ' 1';
    await f.manager.receive(incoming(cmd, 'bob'));
    await f.manager.receive(incoming('/tab task-accept ' + t.id + ' 2'));
    assert.equal(f.store.taskRecord(t.id)?.userAcceptance, undefined);
    await f.manager.receive(incoming(cmd));
    assert.equal(f.store.taskRecord(t.id)?.userAcceptance?.source, 'chat');
    assert.equal(f.agent.inputs.length, 0);
    const child = await f.manager.tasks.createChild(t.sessionId!, {
      key: 'test',
      title: '复核',
      objective: '复核',
      criteria: '交付',
      start: false,
    });
    assert.equal(f.store.taskRecord(t.id)?.userAcceptance, undefined);
    assert.throws(() => f.manager.tasks.acceptRoot(child.id, 1, 'dashboard'), /父任务验收/);
  } finally {
    await f.cleanup();
  }
});
test('unfinished delivery turn cannot be accepted even when the agent has already reported', async () => {
  const f = fixture(),
    gate = Promise.withResolvers<void>();
  f.agent.handler = async (run) => {
    f.manager.tasks.report(run.session.id, result);
    await gate.promise;
  };
  try {
    const t = await f.manager.createDashboardTask({
      key: 'busy',
      title: '工作',
      objective: '交付',
      start: true,
      workspace: 'default',
      agent: 'codex',
    });
    await until(() => !!f.store.taskRecord(t.taskId!)?.result);
    assert.throws(() => f.manager.tasks.acceptRoot(t.taskId!, 1, 'dashboard'), /未结束/);
    gate.resolve();
    await f.manager.idle();
    assert.equal(f.manager.tasks.acceptRoot(t.taskId!, 1, 'dashboard').userAcceptance?.revision, 1);
  } finally {
    gate.resolve();
    await f.cleanup();
  }
});

test('old answered questions since acceptance reopen once without replaying work or reviving earlier questions', async () => {
  const f = fixture();
  f.config.taskAcceptance = { enabled: true };
  try {
    const make = (thread: string, after: boolean) => {
      const s = f.store.create(incoming('', 'alice', thread).route, 'codex', f.dir);
      const t = f.manager.tasks.adoptSession(s.id);
      t.state = 'completed';
      t.result = result;
      t.revision = 1;
      t.goalStartedWork = true;
      const job = f.store.enqueueTask(t.id, t.id + ':user:previous', '追问：进展？');
      job.followUp = true;
      job.state = 'done';
      job.outcome = 'completed';
      f.store.saveTaskJob(job);
      t.userAcceptance = { source: 'dashboard', revision: 1, at: job.at + (after ? -10 : 10) };
      f.store.saveTask(t);
      return t;
    };
    const a = make('after', true),
      b = make('before', false);
    f.manager.tasks.start();
    f.manager.tasks.acceptance.sync();
    assert.equal(f.store.taskRecord(a.id)?.state, 'waiting');
    assert.equal(f.store.taskRecord(a.id)?.revision, 2);
    assert.equal(f.store.taskRecord(a.id)?.userAcceptance, undefined);
    assert.equal(f.store.taskRecord(b.id)?.state, 'completed');
    assert.equal(f.store.taskJobs().length, 2);
    assert.equal(f.agent.inputs.length, 0);
    f.config.taskAcceptance = { enabled: false };
    f.manager.submit(a.sessionId!, '继续核对');
    await until(() => f.agent.inputs.length === 1);
    assert.equal(f.store.taskRecord(a.id)?.followUpAnswered, undefined);
  } finally {
    await f.cleanup();
  }
});
test('one send action keeps the original text, rejects stale delivery drafts, and deduplicates retries', async () => {
  const f = fixture(),
    server = createDashboard(f.manager, 'secret');
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const t = delivered(f);
    const url =
      'http://127.0.0.1:' +
      (server.address() as { port: number }).port +
      '/api/sessions/' +
      t.sessionId +
      '/messages';
    const version = () => f.manager.taskCatalog().find((n) => n.taskId === t.id)!.inputVersion;
    const text = '为什么还会出现重复视频？';
    const send = (inputVersion?: string) =>
      fetch(url, {
        method: 'POST',
        headers: { Authorization: 'Bearer secret', 'Content-Type': 'application/json' },
        body: JSON.stringify({ inputVersion, key: '12345678-0000-4000-a000-000000000000', text }),
      });
    const old = version();
    assert.ok(old);
    f.manager.tasks.acceptRoot(t.id, t.revision, 'dashboard');
    assert.equal((await send(old)).status, 400);
    assert.ok(f.store.taskRecord(t.id)?.userAcceptance);
    const current = version();
    assert.notEqual(current, old);
    assert.ok((await send(current)).ok);
    assert.ok((await send(current)).ok);
    await until(() => f.agent.inputs.length === 1);
    await f.manager.idle();
    assert.ok(f.agent.inputs[0]?.text.startsWith(text));
    assert.equal(f.store.taskRecord(t.id)?.userAcceptance, undefined);
    assert.equal(f.store.taskRecord(t.id)?.state, 'waiting');
    assert.equal(f.store.taskJobs().filter((j) => j.taskId === t.id && j.text === text).length, 1);
  } finally {
    server.close();
    await f.cleanup();
  }
});
