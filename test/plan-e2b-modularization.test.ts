import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { channelCapabilities } from '../src/channels/capabilities.js';
import { DingTalkChannel } from '../src/channels/dingtalk.js';
import { LarkChannel } from '../src/channels/lark.js';
import { WechatChannel } from '../src/channels/wechat.js';
import { WECHAT_BASE } from '../src/channels/wechat-api.js';
import { WecomChannel } from '../src/channels/wecom.js';
import { TaskContinuity } from '../src/core/continuity.js';
import { ContinuityNotifier } from '../src/core/continuity/notifications.js';
import { ContinuityStore } from '../src/core/continuity/store.js';
import type { Grant, Node, Notice } from '../src/core/continuity/types.js';
import { Manager, type ManagerStreamEvent } from '../src/core/manager.js';
import { ManagerEventBus } from '../src/core/manager/event-bus.js';
import type { Channel, ChannelCapabilities, Interaction } from '../src/core/types.js';
import { fixture, incoming, until } from './helpers.js';

const methods = {
  acknowledgeMessage: ['acknowledgeMessage'],
  sendDocument: ['sendDocument'],
  checkGroupPermission: ['checkGroupPermission'],
  managementCards: ['sendManagement'],
  managementFallback: ['sendManagementFallback'],
  managementActions: ['onManagementAction'],
  downloadAttachments: ['downloadAttachments'],
  recentAttachments: ['recentAttachments'],
  referencedAttachments: ['referencedAttachments'],
  groupReferences: ['groupReferences'],
  sessionCloseNotice: ['sendSessionClosed'],
  interactions: ['sendInteraction'],
  topicEntries: ['createTopic'],
  sessionCards: ['sendSessionCard', 'updateSessionCard'],
  toolCards: ['sendToolProgress', 'updateToolProgress'],
} satisfies Record<keyof ChannelCapabilities, (keyof Channel)[]>;

function expected(channel: Channel) {
  return Object.fromEntries(
    Object.entries(methods).map(([key, names]) => [
      key,
      names.every((name) => typeof channel[name] === 'function'),
    ]),
  );
}

test('all four adapters explicitly declare the capabilities implemented by their methods', () => {
  const config = { id: 'mock', allowedUsers: ['alice'] };
  const resolve = () => 'fixture';
  const channels = [
    new LarkChannel(
      {
        ...config,
        type: 'lark',
        appIdEnv: 'ID',
        appSecretEnv: 'SECRET',
        botOpenId: 'bot',
        domain: 'feishu',
      },
      resolve,
    ),
    new WecomChannel({ ...config, type: 'wecom', botIdEnv: 'ID', secretEnv: 'SECRET' }, resolve),
    new DingTalkChannel(
      { ...config, type: 'dingtalk', clientIdEnv: 'ID', clientSecretEnv: 'SECRET' },
      resolve,
    ),
    new WechatChannel(
      { ...config, type: 'wechat', botIdEnv: 'ID', tokenEnv: 'TOKEN', baseUrl: WECHAT_BASE },
      resolve,
    ),
  ];
  for (const channel of channels) {
    assert.deepEqual(channel.capabilities, expected(channel), channel.platform);
    assert.equal(channelCapabilities(channel), channel.capabilities);
  }
});

test('legacy channels derive flags dynamically and explicit declarations take precedence', () => {
  const mock: Channel = {
    id: 'mock',
    platform: 'local',
    async start() {},
    async stop() {},
    async send() {},
  };
  const minimal = channelCapabilities(mock);
  assert.deepEqual(minimal, expected(mock));
  assert.ok(Object.values(minimal).every((flag) => flag === false));
  for (const name of Object.values(methods).flat()) {
    Object.assign(mock, { [name]: async () => {} });
    assert.deepEqual(channelCapabilities(mock), expected(mock), name);
  }
  assert.ok(Object.values(channelCapabilities(mock)).every((flag) => flag === true));
  assert.equal(channelCapabilities({ ...mock, capabilities: minimal }), minimal);
});

test('ContinuityStore persists JSON, orders replacements, prunes by kind and deletes', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'tab-e2b-'));
  const file = join(dir, 'state.sqlite');
  let db = new DatabaseSync(file);
  t.after(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const first = new ContinuityStore(db);
  first.save('ticket', 'a', { n: 1 });
  first.save('ticket', 'b', { n: 2 });
  first.save('ticket', 'a', { n: 3 });
  first.save('grant', 'a', { rights: ['send'] });
  db.close();
  db = new DatabaseSync(file);
  const store = new ContinuityStore(db);
  assert.deepEqual(store.get('grant', 'a'), { rights: ['send'] });
  assert.deepEqual(store.list('ticket'), [{ n: 3 }, { n: 2 }]);
  assert.deepEqual(store.list('ticket', 1), [{ n: 3 }]);
  store.pruneExpired(Date.now() + 11 * 60_000);
  assert.deepEqual(store.list('ticket'), []);
  assert.equal(store.list('grant').length, 1);
  store.delete('grant', 'a');
  assert.equal(store.get('grant', 'a'), undefined);
});

function notices(t: TestContext) {
  const f = fixture();
  t.after(f.cleanup);
  const route = incoming('').route;
  const s = f.store.create(route, 'codex', f.dir);
  const node: Node = { s, title: 'Example' };
  const grant: Grant = {
    id: 'g',
    version: 1,
    link: 'dm',
    scope: 'node',
    anchor: s.id,
    active: true,
    notify: true,
    discover: false,
    future: false,
    rights: ['approve'],
    members: [s.id],
    excluded: [],
    workspace: f.dir,
    origin: 'local',
    since: 0,
  };
  const access = {
    links: () => [{ id: 'dm', route, at: 0 }],
    grants: () => [grant],
    tree: () => ({ nodes: new Map([[s.id, node]]), byTask: new Map<string, Node>() }),
    visible: () => [node],
    eligible: () => true,
    active: () => grant.active,
    covers: () => true,
  };
  const request: Interaction = {
    id: 'request',
    kind: 'approval',
    sessionId: s.id,
    createdAt: Date.now(),
    title: 'Approval',
    detail: 'Details',
  };
  return { store: f.store.continuity, access, request, sid: s.id };
}

test('a duplicate approval notice and repeated kicks deliver once, close waits for in-flight delivery', async (t) => {
  const { store, access, request, sid } = notices(t);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const sent: string[] = [];
  const notifier = new ContinuityNotifier(
    store,
    access,
    () => [request],
    async (target) => {
      sent.push(target.id);
      await gate;
    },
  );
  notifier.notice(sid, 'Approve', request.id);
  notifier.notice(sid, 'Approve', request.id);
  notifier.kick();
  await until(() => sent.length === 1);
  notifier.kick();
  notifier.notice(sid, 'Approve', request.id);
  assert.deepEqual(
    store.list<Notice>('notice').map((n) => n.state),
    ['sending'],
  );
  let closed = false;
  const closing = notifier.close().then(() => {
    closed = true;
  });
  await Promise.resolve();
  assert.equal(closed, false);
  release();
  await closing;
  notifier.notice(sid, 'After close');
  notifier.kick();
  assert.deepEqual(
    store.list<Notice>('notice').map((n) => [n.id, n.state]),
    [[sent[0], 'sent']],
  );
});

test('uncertain deliveries are never replayed and missing interactions cancel pending delivery', async (t) => {
  const { store, access, sid } = notices(t);
  store.save('notice', 'interrupted', { id: 'interrupted', sid, state: 'sending' });
  let attempts = 0;
  const queue = new ContinuityNotifier(
    store,
    access,
    () => [],
    async () => {
      attempts++;
      throw Error('offline');
    },
  );
  queue.notice(sid, 'Expired', 'gone');
  queue.notice(sid, 'Offline');
  await until(() =>
    store.list<Notice>('notice').every((n) => !['sending', 'pending'].includes(n.state)),
  );
  queue.kick();
  await queue.close();
  assert.equal(attempts, 1);
  assert.deepEqual(
    store
      .list<Notice>('notice')
      .map((n) => n.state)
      .sort(),
    ['cancelled', 'offline', 'unconfirmed'],
  );
});

test('ManagerEventBus isolates subscribers, tracks committed changes and disconnects from Store', (t) => {
  const { store, cleanup } = fixture();
  t.after(cleanup);
  const bus = new ManagerEventBus(store);
  const events: ManagerStreamEvent[] = [];
  const before = bus.streamVersion();
  bus.subscribe(() => {
    throw Error('disconnected');
  });
  const unsubscribe = bus.subscribe((event) => events.push(event));
  assert.throws(
    () =>
      store.atomic(() => {
        store.continuity.save('ticket', 'rollback', {});
        throw Error('rollback');
      }),
    /rollback/,
  );
  assert.equal(bus.streamVersion(), before);
  store.continuitySave('ticket', 'saved', {});
  const event = store.event('session', 'system', 'message');
  assert.equal(bus.streamVersion(), before + 2);
  assert.deepEqual(events, [
    { type: 'state_version', version: before + 1 },
    { type: 'transcript_event', sessionId: 'session', eventId: event.id, eventType: 'system' },
  ]);
  unsubscribe();
  bus.emitStateVersion();
  assert.equal(events.length, 2);
  bus.subscribe((e) => events.push(e));
  bus.close();
  store.continuitySave('ticket', 'saved', undefined);
  assert.equal(events.length, 2);
});

test('Manager and TaskContinuity still pair, grant and display the same task without starting it', async (t) => {
  const { manager, channel, agent, store, cleanup } = fixture();
  t.after(cleanup);
  assert.ok(manager instanceof Manager);
  const c = manager.continuity;
  assert.ok(c instanceof TaskContinuity);
  const challenge = c.pair({ account: channel.id });
  const msg = { ...incoming(challenge.command, 'alice', ''), direct: true };
  await manager.receive(msg);
  const link = c.confirm(challenge.id, {
    sender: msg.route.sender,
    conversation: msg.route.conversation,
  });
  const task = await manager.createDashboardTask({ key: 'example', title: 'Example' });
  const { token } = c.preview(task.key, {
    link: link.id,
    scope: 'node',
    rights: ['send'],
    future: false,
    notify: false,
    discover: false,
  });
  const grant = c.grant(task.key, { token });
  assert.deepEqual(c.grant(task.key, { token }), grant);
  const directory = await c.handle({ ...msg, text: '/tab work' });
  const open = directory.buttons.find((b) => b.label === 'Example')!;
  const detail = await c.handle({ ...msg, text: open.command });
  assert.match(detail.text, /Example/);
  assert.equal(c.entries(task.key).entries[0]?.id, grant.id);
  assert.equal(store.get(task.sessionId!)?.route.platform, 'local');
  assert.equal(manager.streamStateVersion(), store.writeRevision);
  assert.equal(agent.inputs.length, 0);
  c.revoke(grant.id, { version: grant.version });
  await assert.rejects(c.handle({ ...msg, text: open.command }), /节点/);
});

test('public entry points stay within E2-b line budgets', () => {
  const lines = (name: string) =>
    readFileSync(new URL('../src/core/' + name + '.ts', import.meta.url), 'utf8')
      .trimEnd()
      .split('\n').length;
  assert.ok(lines('continuity') < 1700);
  assert.ok(lines('manager') <= 7179 - 1200);
});
