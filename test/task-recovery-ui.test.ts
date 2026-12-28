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

test('a stopped waiting task offers resume and disables its composer', async () => {
  const { composerState, taskRecoveryState } = await module();
  const session = { status: 'idle', stopped: true };
  const task = { state: 'waiting' };
  assert.deepEqual(taskRecoveryState(session, task), {
    needed: true,
    canResume: true,
    action: 'resume',
    text: '任务已手动停止。点击“继续任务”恢复此任务。',
  });
  assert.deepEqual(composerState(session, task), {
    disabled: true,
    hint: '任务已暂停，请先继续任务。',
  });

  for (const unaffected of [
    { state: 'completed' },
    { state: 'cancelled' },
    { state: 'waiting', executionMode: 'interactive' },
  ]) {
    const unstoppedSession = { ...session, stopped: false };
    assert.equal(taskRecoveryState(session, unaffected).needed, false);
    assert.equal(taskRecoveryState(session, unaffected).canResume, false);
    assert.deepEqual(
      composerState(session, unaffected),
      composerState(unstoppedSession, unaffected),
    );
  }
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
  assert.match(view.text, /更换模型/);
});

test('the composer uses the saved model for both empty and nonempty continuation', async () => {
  const { composerState, composerButtonLabel, recoveryTarget } = await module();
  const failure = {
    id: 'failure',
    stageId: 'stage',
    kind: 'model',
    model: 'deepseek-v4.1-flash',
    effects: 'none',
    settingsRevision: 3,
  };
  const task = { state: 'blocked', failure };
  const session = {
    status: 'error',
    currentStageId: 'stage',
    settingsRevision: 3,
    settings: { model: failure.model },
  };
  const before = composerState(session, task);
  assert.equal(before.recoveryAction, 'choose');
  assert.equal(composerButtonLabel(before.recoveryAction, 'draft'), '选择模型');
  const saved = { ...session, settings: { model: 'new-model' }, settingsRevision: 4 };
  const after = composerState(saved, task);
  assert.equal(after.disabled, false);
  assert.match(after.hint, /new-model/);
  assert.doesNotMatch(after.hint, /deepseek|不可用/);
  assert.equal(composerButtonLabel(after.recoveryAction, '  '), '继续任务');
  assert.equal(composerButtonLabel(after.recoveryAction, 'draft'), '发送并继续');
  assert.deepEqual(recoveryTarget(saved, task), {
    failure,
    expectedStageId: 'stage',
    expectedRevision: 4,
  });
  assert.equal(
    composerState(saved, { ...task, failure: { ...failure, settingsRevision: undefined } })
      .recoveryAction,
    'continue',
  );
  assert.equal(
    composerState({ ...saved, modelFallback: { model: 'new-model' } }, task).recoveryAction,
    'choose',
  );
  assert.equal(composerState(saved, { ...task, state: 'waiting' }).recoveryAction, undefined);
  assert.equal(composerState({ ...saved, status: 'detached' }, task).disabled, true);
  assert.equal(
    composerState(saved, { ...task, failure: { ...failure, settingsRevision: 4 } }).recoveryAction,
    'choose',
  );
});

test('selecting a new model cannot skip reconciliation after tool execution', async () => {
  const { composerState, taskRecoveryState } = await module();
  const session = { status: 'error', settings: { model: 'available' } };
  const task = {
    state: 'blocked',
    failure: { kind: 'model', model: 'missing', effects: 'unknown' },
  };
  assert.equal(taskRecoveryState(session, task).action, 'reconcile');
  assert.equal(composerState(session, task).recoveryAction, 'check');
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

test('an uncertain outcome offers a check in the composer, with optional user context', async () => {
  const { composerButtonLabel, composerState, reconciliationTarget } = await module();
  const session = { status: 'interrupted', currentStageId: 'stage', settingsRevision: 7 };
  const task = {
    state: 'blocked',
    failure: { id: 'failure', stageId: 'stage', kind: 'interrupted', effects: 'unknown' },
  };
  const view = composerState(session, task);
  assert.equal(view.recoveryAction, 'check');
  assert.equal(composerButtonLabel(view.recoveryAction, ''), '先检查再继续');
  assert.match(view.hint, /先检查/);
  const target = reconciliationTarget(session, task, '   ');
  assert.match(target.text, /先检查.*先问我.*不要重复执行/);
  assert.doesNotMatch(target.text, /已核对/);
  assert.equal(target.failure.id, task.failure.id);
  assert.equal(task.state, 'blocked');
  assert.match(reconciliationTarget(session, task, 'a'.repeat(16000)).error, /精简/);
  assert.match(
    reconciliationTarget({ ...session, currentStageId: 'stage-2' }, task, '').error,
    /变化/,
  );
  assert.deepEqual(reconciliationTarget(session, task, ' 已生成文件 '), {
    failure: task.failure,
    expectedStageId: 'stage',
    expectedRevision: 7,
    text: target.text + '\n补充说明：已生成文件',
  });
});

test('an inherited backend variant failure uses saved model settings without a second selection', async () => {
  const { composerState } = await module();
  const session = { status: 'error', settings: { model: 'Ark' }, settingsRevision: 2 };
  const task = {
    state: 'blocked',
    failure: { kind: 'model', model: 'Ark', code: 'inherited_model_variant', effects: 'none' },
  };
  const state = composerState(session, task);
  assert.equal(state.recoveryAction, 'continue');
  assert.match(state.hint, /档位不兼容未发送/);
  assert.equal(
    composerState(session, {
      ...task,
      failure: { ...task.failure, code: 'unsupported_model_variant', settingsRevision: 2 },
    }).recoveryAction,
    'choose',
  );
});
