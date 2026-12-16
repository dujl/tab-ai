import { test } from 'node:test';
import assert from 'node:assert/strict';
const module = () => import(new URL('../src/web/public/workbench.js', import.meta.url).href);

test('an interrupted scheduled task exposes explicit continuation without changing its state', async () => {
  const { taskRecoveryState } = await module();
  const session = { id: 'video', status: 'interrupted' };
  const task = { id: 'task', state: 'blocked' };
  const view = taskRecoveryState(session, task);
  assert.equal(view.needed, true);
  assert.equal(view.canResume, true);
  assert.match(view.text, /上轮已中断/);
  assert.match(view.text, /继续任务/);
  assert.equal(task.state, 'blocked');
  assert.equal(session.status, 'interrupted');
});

test('continuation stays unavailable while a task is running, closed or handed to a native terminal', async () => {
  const { taskRecoveryState } = await module();
  for (const status of ['running', 'waiting', 'closed', 'detached']) {
    const view = taskRecoveryState({ status }, { id: 'task', state: 'blocked' });
    assert.equal(view.canResume, false, status);
  }
  assert.equal(taskRecoveryState({ status: 'interrupted' }, { state: 'cancelled' }).needed, false);
  assert.equal(
    taskRecoveryState({ status: 'interrupted' }, { state: 'waiting', executionMode: 'interactive' })
      .needed,
    false,
  );
  assert.equal(taskRecoveryState({ status: 'interrupted' }).needed, false);
});

test('a paused task offers continuation but preserves the explicit paused state', async () => {
  const { taskRecoveryState } = await module();
  const task = { id: 'task', state: 'paused' };
  const view = taskRecoveryState({ status: 'idle' }, task);
  assert.equal(view.needed, true);
  assert.equal(view.canResume, true);
  assert.match(view.text, /已暂停/);
  assert.equal(task.state, 'paused');
});

test('a historical shutdown error describes the interrupted turn while ordinary text stays intact', async () => {
  const { taskEventText } = await module();
  assert.match(taskEventText({ type: 'error', text: '服务正在关闭' }), /该轮因服务重启中断/);
  assert.equal(taskEventText({ type: 'user', text: '服务正在关闭' }), '服务正在关闭');
  assert.equal(taskEventText({ type: 'error', text: '真实执行错误' }), '真实执行错误');
});

test('a rejected model exposes correction rather than an unchanged continuation', async () => {
  const { taskRecoveryState } = await module();
  const view = taskRecoveryState(
    { status: 'error' },
    {
      state: 'blocked',
      failure: { kind: 'model', model: 'bad-model', message: 'unsupported model', effects: 'none' },
    },
  );
  assert.equal(view.action, 'model');
  assert.match(view.text, /bad-model/);
  assert.match(view.text, /修正/);
});

test('unknown side effects require reconciliation while login errors expose diagnosis', async () => {
  const { taskRecoveryState } = await module();
  assert.equal(
    taskRecoveryState(
      { status: 'error' },
      {
        state: 'blocked',
        failure: { kind: 'unknown', effects: 'unknown', message: 'connection lost after commit' },
      },
    ).action,
    'reconcile',
  );
  assert.equal(
    taskRecoveryState(
      { status: 'error' },
      { state: 'blocked', failure: { kind: 'auth', effects: 'none', message: 'login failed' } },
    ).action,
    'diagnose',
  );
});

test('reconciliation drafts are isolated by child session and failure identity', async () => {
  const { createRecoveryEvidenceDrafts } = await module();
  const drafts = createRecoveryEvidenceDrafts();
  assert.equal(drafts.select('child-a', 'failure-a'), '');
  drafts.save('A receipt was reconciled');
  assert.equal(drafts.select('child-b', 'failure-b'), '');
  drafts.save('B files were checked');
  assert.equal(drafts.select('child-a', 'failure-a'), 'A receipt was reconciled');
  assert.equal(drafts.select('child-a', 'new-failure'), '');
  assert.equal(drafts.matches('child-a', 'failure-a'), false);
  assert.equal(drafts.select('child-b', 'failure-b'), 'B files were checked');
});

test('reconciliation rejects blank evidence and stale stages, and binds the reviewed failure', async () => {
  const { reconciliationTarget } = await module();
  const session = { currentStageId: 'stage-1', settingsRevision: 7 };
  const task = { failure: { id: 'failure', stageId: 'stage-1' } };
  assert.match(reconciliationTarget(session, task, '   ').error, /请填写/);
  assert.match(
    reconciliationTarget({ ...session, currentStageId: 'stage-2' }, task, '已核对').error,
    /变化/,
  );
  assert.deepEqual(reconciliationTarget(session, task, ' 已核对 '), {
    failure: task.failure,
    expectedStageId: 'stage-1',
    expectedRevision: 7,
    text: '已核对',
  });
});
