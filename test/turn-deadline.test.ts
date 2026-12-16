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

test('silent tool gets a warning after a minute and an earlier cutoff even with identical telemetry', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const errors: TurnTimeoutError[] = [];
  let warnings = 0;
  const deadline = new TurnDeadline(
    new AbortController().signal,
    1800000,
    3600000,
    (e) => errors.push(e),
    { warn: () => warnings++ },
  );
  const tool = { id: 'x', name: 'private text', status: 'running' as const };
  deadline.processAlive = () => true;
  deadline.tool(tool);
  deadline.usage({ source: 'agy', contextTokens: 22 });
  t.mock.timers.tick(59000);
  deadline.usage({ source: 'agy', contextTokens: 22, sampleId: '2' });
  deadline.tool({ ...tool, durationMs: 59000 });
  assert.equal(warnings, 0);
  t.mock.timers.tick(1000);
  const warning = deadline.alert!;
  assert.equal(warning.processAlive, true);
  assert.equal(warning.lastActivityAt, 1000);
  assert.match(warning.evidence, /用量更新.*1 个工具/);
  assert.doesNotMatch(warning.evidence, /private/);
  assert.equal(warning.deadlineAt, 301000);
  assert.equal(warning.extendUntil, 1801000);
  t.mock.timers.tick(239999);
  assert.equal(warnings, 1);
  assert.equal(errors.length, 0);
  t.mock.timers.tick(1);
  assert.equal(errors[0]?.limitMs, 300000);
  assert.equal(deadline.alert, undefined);
  assert.equal(deadline.extend(warning.id), false);
});

test('manual waiting only extends this silence and never exceeds the hard total deadline', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const errors: TurnTimeoutError[] = [];
  const deadline = new TurnDeadline(
    new AbortController().signal,
    1800000,
    600000,
    (e) => errors.push(e),
    { warn: () => {} },
  );
  t.mock.timers.tick(60000);
  const warning = deadline.alert!;
  assert.equal(deadline.extend('other'), false);
  assert.equal(deadline.extend(warning.id), true);
  assert.equal(deadline.extend(warning.id), false);
  assert.equal(deadline.alert?.deadlineAt, 601000);
  t.mock.timers.tick(300000);
  assert.equal(errors.length, 0);
  t.mock.timers.tick(240000);
  assert.equal(errors[0]?.kind, 'total');
  assert.equal(errors[0]?.lastActivityAt, 1000);
});

test('new output clears silence, invalidates old actions and human waits do not trigger alerts', (t) => {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 1000 });
  const warnings: string[] = [];
  const deadline = new TurnDeadline(
    new AbortController().signal,
    1800000,
    3600000,
    () => assert.fail(),
    { warn: (w) => warnings.push(w.id) },
  );
  const tool = { id: 'x', name: 'test', status: 'running' as const };
  deadline.tool(tool);
  t.mock.timers.tick(60000);
  assert.equal(deadline.extend(warnings[0]!), true);
  deadline.tool({ ...tool, output: 'progress' });
  assert.equal(deadline.alert, undefined);
  t.mock.timers.tick(60000);
  assert.equal(warnings.length, 2);
  assert.equal(deadline.extend(warnings[0]!), false);
  assert.equal(deadline.alert?.extended, false);
  const resume = deadline.waitForInput();
  t.mock.timers.tick(600000);
  assert.equal(deadline.alert, undefined);
  assert.equal(warnings.length, 2);
  resume();
  t.mock.timers.tick(60000);
  assert.equal(warnings.length, 3);
  deadline.close();
  t.mock.timers.tick(600000);
  assert.equal(warnings.length, 3);
});
