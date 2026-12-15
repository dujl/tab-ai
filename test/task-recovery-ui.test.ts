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
