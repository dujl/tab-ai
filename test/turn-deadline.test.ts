import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TurnDeadline, TurnTimeoutError } from '../src/core/turn-deadline.js';

test('native activity renews idle time without resetting the total limit', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const errors: TurnTimeoutError[] = [];
  const deadline = new TurnDeadline(new AbortController().signal, 100, 500, (e) => errors.push(e));
  for (let i = 0; i < 6; i++) {
    t.mock.timers.tick(80);
    deadline.activity();
  }
  assert.equal(errors.length, 0);
  t.mock.timers.tick(20);
  assert.equal(errors.length, 1);
  assert.equal(errors[0]!.kind, 'total');
  assert.equal(errors[0]!.elapsedMs, 500);
  assert.equal(errors[0]!.lastActivityAt, 1480);
  assert.match(errors[0]!.message, /总时长上限/);
  deadline.activity();
  t.mock.timers.tick(1000);
  assert.equal(errors.length, 1);
});

test('silent runs expire with an explicit idle reason and retain the latest activity time', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const errors: TurnTimeoutError[] = [];
  const deadline = new TurnDeadline(new AbortController().signal, 100, 1000, (e) => errors.push(e));
  t.mock.timers.tick(50);
  deadline.activity();
  t.mock.timers.tick(99);
  assert.equal(errors.length, 0);
  t.mock.timers.tick(1);
  assert.equal(errors[0]!.kind, 'idle');
  assert.equal(errors[0]!.limitMs, 100);
  assert.equal(errors[0]!.elapsedMs, 150);
  assert.equal(errors[0]!.lastActivityAt, 1050);
  assert.match(errors[0]!.message, /未收到 Agent 活动/);
  assert.match(errors[0]!.message, /不会自动重跑/);
});

test('overlapping input requests suspend only the idle limit and resume once each', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const errors: TurnTimeoutError[] = [];
  const deadline = new TurnDeadline(new AbortController().signal, 100, 1000, (e) => errors.push(e));
  const resume1 = deadline.waitForInput(),
    resume2 = deadline.waitForInput();
  t.mock.timers.tick(200);
  resume1();
  resume1();
  deadline.activity();
  t.mock.timers.tick(200);
  assert.equal(errors.length, 0);
  resume2();
  t.mock.timers.tick(99);
  assert.equal(errors.length, 0);
  t.mock.timers.tick(1);
  assert.equal(errors[0]!.kind, 'idle');
  assert.equal(errors[0]!.lastActivityAt, 1400);
});

test('human input cannot bypass the total runtime limit', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const errors: TurnTimeoutError[] = [];
  const deadline = new TurnDeadline(new AbortController().signal, 100, 500, (e) => errors.push(e));
  const resume = deadline.waitForInput();
  t.mock.timers.tick(500);
  assert.equal(errors[0]!.kind, 'total');
  resume();
  t.mock.timers.tick(1000);
  assert.equal(errors.length, 1);
});

for (const stop of ['abort', 'close', 'already-aborted'] as const) {
  test(`${stop} removes both deadlines and late callbacks cannot revive them`, (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
    const controller = new AbortController();
    if (stop === 'already-aborted') controller.abort();
    let expired = 0;
    const deadline = new TurnDeadline(controller.signal, 100, 500, () => expired++);
    const resume = deadline.waitForInput();
    if (stop === 'abort') controller.abort();
    if (stop === 'close') deadline.close();
    resume();
    deadline.activity();
    t.mock.timers.tick(1000);
    assert.equal(expired, 0);
  });
}
