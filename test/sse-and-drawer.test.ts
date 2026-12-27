import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test, type TestContext } from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { createDashboard } from '../src/web/server.js';
import { createSseClient, parseSseChunk } from '../src/web/public/sse-client.js';
import {
  collectAttentionItems,
  handleDrawerKey,
  nextDrawerIndex,
} from '../src/web/public/approval-drawer.js';
import { fixture, incoming, until } from './helpers.js';

const headers = { Authorization: 'Bearer local-key' };
async function dashboard(t: TestContext) {
  const f = fixture();
  const server = createDashboard(f.manager, 'local-key', { heartbeatMs: 25 });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  const url = base + '/api/events/stream';
  const close = () => new Promise<void>((resolve) => server.close(() => resolve()));
  t.after(async () => {
    if (server.listening) await close();
    await f.cleanup();
  });
  return { ...f, base, url, close };
}

async function stream(url: string) {
  const response = await fetch(url, { headers });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  assert.equal(response.headers.get('cache-control'), 'no-cache, no-transform');
  assert.equal(response.headers.get('x-accel-buffering'), 'no');
  assert.equal(response.headers.get('connection'), 'keep-alive');
  const frames: { type: string; data: Record<string, unknown> }[] = [];
  const read = async () => {
    let buffer = '';
    const decoder = new TextDecoder();
    for await (const chunk of response.body!) {
      buffer = parseSseChunk(
        buffer + decoder.decode(chunk, { stream: true }),
        (type: string, data: string) => {
          frames.push({ type, data: JSON.parse(data) });
        },
      );
    }
    assert.equal(buffer, '');
  };
  const ended = read();
  await until(() => frames.length > 0);
  return { frames, ended };
}

test('stream requires bearer authentication and validates origin before streaming', async (t) => {
  const { base, url } = await dashboard(t);
  assert.equal((await fetch(url)).status, 401);
  assert.equal((await fetch(url + '?token=local-key')).status, 401);
  assert.equal(
    (await fetch(url + '?token=local-key', { headers: { Authorization: 'Bearer wrong' } })).status,
    401,
  );
  assert.equal(
    (await fetch(url, { headers: { ...headers, Origin: 'https://example.org' } })).status,
    403,
  );
  for (const asset of ['approval-drawer.js', 'sse-client.js']) {
    const response = await fetch(base + '/' + asset);
    assert.equal(await response.text(), readFileSync('src/web/public/' + asset, 'utf8'));
  }
});

test(
  'SSE sends live metadata, batches state, and ends at manager shutdown',
  { timeout: 5000 },
  async (t) => {
    const { manager, store, agent, dir, url } = await dashboard(t);
    const session = store.create(incoming('').route, 'codex', dir);
    const { frames, ended } = await stream(url);
    assert.deepEqual(frames[0], {
      type: 'state_version',
      data: { version: manager.streamStateVersion() },
    });
    frames.length = 0;
    for (let i = 0; i < 5; i++) store.save(session);
    const version = store.writeRevision;
    const event = store.event(session.id, 'assistant', 'private message');
    store.updateEvent(event.id, 'new private message');
    manager.channelStates.set('test-lark', {
      state: 'ready',
      at: Date.now(),
      detail: 'private detail',
    });
    await until(
      () =>
        frames.some((f) => f.type === 'state_version') &&
        frames.some((f) => f.type === 'heartbeat'),
    );
    assert.deepEqual(
      frames.filter((f) => f.type !== 'heartbeat'),
      [
        ...Array(2).fill({
          type: 'transcript_event',
          data: { sessionId: session.id, eventId: event.id, eventType: 'assistant' },
        }),
        { type: 'channel_state', data: { channelId: 'test-lark', state: 'ready' } },
        { type: 'state_version', data: { version } },
      ],
    );
    assert.equal(typeof frames.find((f) => f.type === 'heartbeat')?.data.at, 'number');
    agent.handler = async ({ hooks, signal }) => {
      await hooks.ask({ kind: 'approval', title: 'test', detail: 'private' }, signal);
    };
    const interactions = () => frames.filter((f) => f.type === 'interaction_changed');
    const start = performance.now();
    manager.submit(session.id, 'go');
    await until(() => interactions().length === 1);
    assert.ok(performance.now() - start < 200);
    const request = manager.interactions()[0]!;
    assert.deepEqual(interactions()[0]!.data, { sessionId: session.id, requestId: request.id });
    const answered = performance.now();
    manager.answer(session.id, request.id, { allow: false });
    await until(() => interactions().length === 2);
    assert.ok(performance.now() - answered < 200);
    assert.deepEqual(interactions()[1], interactions()[0]);
    await manager.idle();
    manager.beginShutdown();
    await ended;
    const unavailable = await fetch(url, { headers });
    assert.equal(unavailable.status, 503);
    assert.deepEqual(await unavailable.json(), { error: '服务正在关闭' });
  },
);

test(
  'server.close ends concurrent active streams without waiting for a heartbeat',
  { timeout: 3000 },
  async (t) => {
    const { url, close } = await dashboard(t);
    const streams = await Promise.all([stream(url), stream(url)]);
    const start = performance.now();
    await Promise.all([close(), ...streams.map((s) => s.ended)]);
    assert.ok(performance.now() - start < 500);
  },
);

test('stream limit releases capacity on client disconnect', { timeout: 10000 }, async (t) => {
  const { url, manager } = await dashboard(t);
  const clients = await Promise.all(Array.from({ length: 64 }, () => fetch(url, { headers })));
  assert.ok(clients.every((c) => c.status === 200));
  assert.equal((await fetch(url, { headers })).status, 503);
  await clients[0]!.body!.cancel();
  await until(() => manager['streamListeners'].size === 63);
  const replacement = await fetch(url, { headers });
  assert.equal(replacement.status, 200);
  manager.beginShutdown();
  assert.equal(manager['streamListeners'].size, 0);
  await Promise.all([...clients.slice(1), replacement].map((c) => c.text()));
});

test('cancelled and expired requests each publish exactly one closing notification', async (t) => {
  const { manager, store, agent, config, dir, cleanup } = fixture();
  t.after(cleanup);
  const changes: string[] = [];
  manager.subscribe((event) => {
    if (event.type === 'interaction_changed') changes.push(event.requestId!);
  });
  agent.handler = async ({ hooks, signal }) => {
    await hooks.ask({ kind: 'approval', title: 'manual', detail: 'test' }, signal);
  };
  for (const action of ['cancel', 'expire']) {
    const session = store.create(incoming('', 'alice', action).route, 'codex', dir);
    config.interactionTimeoutMs = action === 'cancel' ? 5000 : 100;
    manager.submit(session.id, 'go');
    if (action === 'cancel') {
      await until(() => changes.length === 1);
      manager.stop(session.id);
    }
    await manager.idle();
    assert.equal(manager.interactions().length, 0);
    assert.equal(changes.length, 2);
    assert.ok(changes[0]);
    assert.equal(changes[0], changes[1]);
    changes.length = 0;
  }
});

test('runtime settings, channel updates and shutdown notify subscribers without database writes', (t) => {
  const { manager, store, config, cleanup } = fixture();
  t.after(cleanup);
  const events: unknown[] = [];
  manager.subscribe((event) => events.push(event));
  const version = store.writeRevision;
  manager.applyRuntimeConfig({ ...config, turnTimeoutMs: 60000 }, new Map());
  manager.updateChannelState('bot', { state: 'error', at: Date.now(), detail: 'internal' });
  manager.beginShutdown();
  assert.deepEqual(events, [
    { type: 'state_version', version },
    { type: 'channel_state', channelId: 'bot', state: 'error' },
    { type: 'state_version', version },
  ]);
});

test('store publishes only committed mutations and isolates failing subscribers', async (t) => {
  const { manager, store, dir, cleanup } = fixture();
  t.after(cleanup);
  const seen: number[] = [];
  const events: string[] = [];
  store.onChange(() => {
    throw Error('unavailable');
  });
  const unsubscribe = store.onChange(() => seen.push(store.writeRevision));
  manager.subscribe(() => {
    throw Error('offline');
  });
  const detach = manager.subscribe((event) => events.push(event.type));
  const session = store.create(incoming('').route, 'codex', dir);
  const before = store.writeRevision;
  assert.throws(
    () =>
      store.atomic(() => {
        store.save(session);
        store.event(session.id, 'assistant', 'discard');
        throw Error('rollback');
      }),
    /rollback/,
  );
  assert.equal(store.writeRevision, before);
  const report = store.reports.request(session, undefined, 'manual', 'unique', 0);
  store.reports.save(report);
  store.stages.save(store.stages.list(session.id)[0]!);
  const task = manager.tasks.adoptSession(session.id);
  const taskRevision = store.writeRevision;
  store.saveTask(task);
  const job = store.enqueueTask(task.id, 'key', 'text');
  store.saveTaskJob(job);
  assert.ok(taskRevision >= before + 3);
  assert.equal(store.writeRevision, taskRevision + 3);
  const event = store.event(session.id, 'assistant', 'ok');
  store.updateEvent(event.id, 'changed');
  store.updateEvent(event.id, 'changed');
  assert.deepEqual(events.slice(-2), ['transcript_event', 'transcript_event']);
  assert.ok(seen.every((revision, i) => !i || revision > seen[i - 1]!));
  assert.equal(events.length, seen.length);
  unsubscribe();
  detach();
  store.save(session);
  assert.notEqual(seen.at(-1), store.writeRevision);
  assert.equal(events.length, seen.length);
});

test('SSE parser retains partial fields, comments, CRLF, multiline data and empty values', () => {
  const seen: string[][] = [];
  let tail = '';
  for (const char of ': welcome\r\n\r\nevent: notice\r\ndata: a:b\r\n: comment\r\ndata:  c\r\n\r\ndata\n\ndata: partial')
    tail = parseSseChunk(tail + char, (type: string, data: string) => seen.push([type, data]));
  assert.deepEqual(seen, [
    ['notice', 'a:b\n c'],
    ['message', ''],
  ]);
  assert.equal(tail, 'data: partial');
});

test('client retries transient failures, resets after a decoded frame, and stops on 401', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(Math, 'random', () => 0);
  const calls: { url: string; init: RequestInit }[] = [];
  const events: unknown[] = [];
  const statuses: string[] = [];
  const client = createSseClient({
    url: '/api/events/stream',
    getToken: () => 'secret',
    onEvent: (e: unknown) => events.push(e),
    onStatus: (status: string) => statuses.push(status),
    fetchImpl: async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      if (calls.length === 1) throw Error('network');
      if (calls.length <= 6) return new Response(null, { status: 503 });
      if (calls.length === 7) {
        const bytes = new TextEncoder().encode('event: channel_state\ndata: {"state":"就绪"}\n\n');
        return new Response(
          new ReadableStream({
            start(c) {
              for (const byte of bytes) c.enqueue(Uint8Array.of(byte));
              c.close();
            },
          }),
        );
      }
      return new Response(null, { status: 401 });
    },
  });
  client.start();
  client.start();
  await flush();
  for (const wait of [1000, 2000, 4000, 8000, 15000, 15000, 1000]) {
    const count = calls.length;
    t.mock.timers.tick(wait - 1);
    assert.equal(calls.length, count);
    t.mock.timers.tick(1);
    await flush();
    assert.equal(calls.length, count + 1);
  }
  assert.deepEqual(events, [{ type: 'channel_state', state: '就绪' }]);
  assert.ok(statuses.includes('connected'));
  assert.equal(statuses.at(-1), 'unauthorized');
  assert.equal(client.isConnected(), false);
  t.mock.timers.tick(60000);
  assert.equal(calls.length, 8);
  for (const call of calls) {
    assert.equal(call.url, '/api/events/stream');
    assert.deepEqual(call.init.headers, {
      Authorization: 'Bearer secret',
      Accept: 'text/event-stream',
    });
    assert.ok(call.init.signal instanceof AbortSignal);
  }
});

test('explicit reconnect rotates authorization and stop aborts the active reader', async () => {
  let token = 'before';
  const attempts: RequestInit[] = [];
  const client = createSseClient({
    url: '/stream',
    getToken: () => token,
    onEvent: () => {},
    fetchImpl: async (_url: string, init: RequestInit) => {
      attempts.push(init);
      return new Response(
        new ReadableStream({
          start(c) {
            c.enqueue(new TextEncoder().encode('event: state_version\ndata: {"version":1}\n\n'));
            init.signal?.addEventListener('abort', () => c.close());
          },
        }),
      );
    },
  });
  client.start();
  await flush();
  assert.ok(client.isConnected());
  token = 'after';
  client.reconnectNow();
  await flush();
  assert.ok(attempts[0]?.signal?.aborted);
  assert.equal(new Headers(attempts[1]?.headers).get('Authorization'), 'Bearer after');
  client.stop();
  await flush();
  assert.ok(attempts[1]?.signal?.aborted);
  assert.equal(client.isConnected(), false);
});

test('attention spans all tasks in risk-independent urgency order and gates review by revision', () => {
  const task = {
    sessionId: 's1',
    id: 'older',
    title: 'First',
    state: 'completed',
    revision: 3,
    updatedAt: 3,
  };
  const request = {
    id: 'a',
    sessionId: 's1',
    kind: 'approval',
    expiresAt: 20,
    createdAt: 5,
    approvalRisk: { level: 'high' },
  };
  const items = collectAttentionItems({
    sessions: [{ id: 's1', agent: 'pi', workspace: '/work' }],
    tasks: [
      task,
      { ...task, id: 'child', parentId: 'older', sessionId: 's2' },
      { ...task, id: 'newer', sessionId: 's3', updatedAt: 4, userAcceptance: { revision: 2 } },
      { ...task, id: 'accepted', sessionId: 's4', userAcceptance: { revision: 3 } },
      { ...task, id: 'running', sessionId: 's5', state: 'running' },
    ],
    interactions: [
      { ...request, id: 'q', kind: 'question', sessionId: 's2', expiresAt: 2 },
      request,
      { ...request, id: 'early', sessionId: 's3', expiresAt: 10 },
      { ...request, id: 'tie', createdAt: 1 },
      { ...request, id: 'q2', kind: 'question', expiresAt: 1 },
    ],
  });
  assert.deepEqual(
    items.map((i) => i.id),
    ['early', 'tie', 'a', 'q2', 'q', 'newer', 'older'],
  );
  assert.deepEqual(items[2], {
    id: 'a',
    kind: 'approval',
    sessionId: 's1',
    taskId: 'older',
    title: 'First',
    agent: 'pi',
    workspace: '/work',
    expiresAt: 20,
    riskLevel: 'high',
    request,
    task,
  });
  assert.equal(items[4]?.taskId, 'child');
  assert.deepEqual(collectAttentionItems({}), []);
});

test('drawer keys wrap, respect inputs and dialogs, and require deliberate high-risk approval', () => {
  const actions: string[] = [];
  const items = [
    { kind: 'approval', riskLevel: 'high' },
    { kind: 'approval', riskLevel: 'medium' },
    { kind: 'question' },
  ];
  const context = {
    items,
    currentIndex: 0,
    select: (i: number) => (context.currentIndex = i),
    allow: () => actions.push('allow'),
    deny: () => actions.push('deny'),
    focusAllow: () => actions.push('focus'),
    jump: () => actions.push('jump'),
    close: () => actions.push('close'),
  };
  const key = (key: string, target = {}) => handleDrawerKey({ key, target }, context);
  assert.equal(nextDrawerIndex([], 0, 1), -1);
  key('a');
  assert.deepEqual(actions, ['focus']);
  key('d');
  key('k');
  assert.equal(context.currentIndex, 2);
  assert.equal(key('a'), false);
  key('ArrowUp');
  assert.equal(context.currentIndex, 1);
  for (const level of ['low', 'medium', 'unknown']) {
    items[1]!.riskLevel = level;
    key('a');
  }
  key('ArrowDown');
  assert.equal(context.currentIndex, 2);
  key('j');
  assert.equal(context.currentIndex, 0);
  key('Enter');
  key('Escape');
  for (const target of [
    { tagName: 'INPUT' },
    { tagName: 'TEXTAREA' },
    { tagName: 'SELECT' },
    { isContentEditable: true },
  ])
    assert.equal(key('d', target), false);
  const saved = Object.getOwnPropertyDescriptor(globalThis, 'document');
  try {
    Object.defineProperty(globalThis, 'document', {
      configurable: true,
      value: { querySelector: () => ({ open: true }) },
    });
    assert.equal(key('d'), false);
  } finally {
    if (saved) Object.defineProperty(globalThis, 'document', saved);
    else Reflect.deleteProperty(globalThis, 'document');
  }
  assert.deepEqual(actions, ['focus', 'deny', 'allow', 'allow', 'allow', 'jump', 'close']);
});

test('both dashboard entry points retain the existing DOM ids and one global drawer', () => {
  const html = readFileSync('src/web/public/index.html', 'utf8');
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((match) => match[1]);
  assert.equal(new Set(ids).size, ids.length);
  // Snapshot of the public ids before the drawer was added. Additional ids are allowed.
  const baseline = `
    client-name navigation overview-label activity-count continuity-launch continuity-count
    add-bot switch-client work-sidebar new toggle-browser session-browser count session-filters
    sessions work-split title task-rename subtitle connection-dot connection-label
    connection-host connection-sync connection-bots work-toggle-sidebar work-fullscreen error
    overview-page metrics overview-create-task recent-tasks attention task-context
    task-breadcrumbs create-child-session task-states task-tabs branch-requests
    acceptance-retries root-review root-review-note root-review-rework root-review-action
    token-usage-panel token-usage-context token-usage-scope token-usage-lifecycle
    token-usage-note token-usage-refresh token-usage-context-meta token-usage-progress
    token-usage-summary token-usage-history token-usage-table token-usage-children
    token-usage-detail token-usage-runs token-usage-more task-detail records-panel
    records-approval-status records-pending records-kinds records-search approval-policy-open
    records-refresh records-usage records-note records-list records-more session-pending
    agent-plans-panel agent-plans-refresh agent-plans-filters agent-plans-note agent-plans-list
    agent-plans-more agents-page agents bots-page channels empty empty-new workspace
    approval-policy-feedback approval-policy-feedback-text approval-policy-feedback-open
    approval-policy-feedback-close agent status source attach open-session stop
    approval-policy-quick workspace-settings reset-session compact-session session-loops native
    pause-task close-session session-instructions instructions-text native-info initial-task
    initial-task-text begin-session im-entry-status im-entry-note im-entry-open transcript-stage
    messages conversation-interactions interactions task-recovery task-recovery-text
    task-diagnose task-recovery-label task-recovery-evidence task-recovery-validation
    task-resume task-recovery-status turn-warning turn-warning-detail extend-wait stop-wait
    message-queue composer child-created child-open child-dismiss child-heading child-parent
    child-back compose-target compose-hint prompt agent-relay session-settings
    session-settings-summary compose-actions child-new queue-send send child-tools
    child-settings child-defaults child-queued child-parallel child-error approval-policy-dialog
    approval-policy-form permission-title approval-policy-target permission-choices
    execution-preset execution-boundary-label execution-boundary execution-description
    permission-summary permission-advanced permission-other approval-advanced
    approval-framework-mode approval-policy-description approval-policy-coverage
    approval-native-settings approval-native-source approval-native-inherit
    approval-native-custom approval-native-load approval-policy-mode approval-native-description
    approval-native-effective execution-capabilities execution-load permission-preview
    permission-warning permission-ack permission-workspace execution-current permission-pending
    permission-actual permission-native-review permission-switch approval-grants
    approval-policy-revoke permission-directory-grants permission-history approval-policy-error
    permission-timing approval-policy-cancel approval-policy-save im-entry-dialog
    im-entry-target im-entry-check-label im-entry-check im-entry-error im-entry-cancel
    im-entry-confirm reset-dialog reset-target reset-error reset-cancel reset-confirm
    maintenance-dialog maintenance-title maintenance-target maintenance-description
    maintenance-items maintenance-error maintenance-close maintenance-refresh maintenance-start
    auth-dialog auth-form token-input workspace-dialog workspace-form workspace-target
    workspace-path workspace-error workspace-cancel workspace-save settings-dialog settings-form
    settings-target settings-message settings-model settings-effort-label settings-effort
    settings-cancel settings-save work-create work-form work-create-title work-cancel
    work-context work-dir work-dirs work-source work-visibility work-pin-label work-pin
    work-goal work-agent work-load work-model work-effort work-model-info work-extra work-name
    work-criteria work-error work-save work-next work-queue work-start queue-edit
    queue-edit-form queue-edit-title queue-edit-text queue-edit-error queue-edit-cancel
    queue-edit-save action-dialog action-heading action-detail rework-dialog rework-form
    rework-heading rework-target rework-text rework-error rework-cancel rework-send
    rename-dialog rename-form rename-heading rename-title rename-error rename-cancel rename-save
    task-dialog task-form task-form-title task-form-note task-title-input task-agent
    task-source-label task-source task-workspace-label task-workspace-input task-objective-input
    task-criteria-input task-context-label task-context-input task-start-now task-form-error
    task-cancel-form task-save bot-dialog bot-form bot-name bot-workspace bot-form-error
    bot-cancel-form bot-save confirm-dialog confirm-text confirm-no confirm-yes approval-reader
    approval-reader-title approval-reader-close approval-reader-status approval-reader-content
  `
    .trim()
    .split(/\s+/);
  for (const id of [
    ...baseline,
    ...['launch', 'count', 'drawer', 'close', 'filters', 'list', 'empty'].map(
      (s) => 'global-inbox-' + s,
    ),
  ])
    assert.ok(ids.includes(id), id);
});
