import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { rmSync } from 'node:fs';
import { test } from 'node:test';
import { normalizeLark } from '../src/channels/normalize.js';
import { Manager } from '../src/core/manager.js';
import { Store } from '../src/core/store.js';
import type { Incoming, ManagementView } from '../src/core/types.js';
import { FakeAgent, FakeChannel, fixture, until } from './helpers.js';

type Fixture = ReturnType<typeof fixture>;
const request = '在新话题中接管订单接管';
const messageId = () => 'om_' + randomUUID();

// Direct replies to a Feishu topic root carry parent_id, even without a quoted turn.
function dm(text: string, root?: string): Incoming {
  return normalizeLark(
    {
      sender: { sender_type: 'user', sender_id: { open_id: 'alice' } },
      message: {
        message_id: messageId(),
        chat_id: 'chat-1',
        chat_type: 'p2p',
        message_type: 'text',
        content: JSON.stringify({ text }),
        ...(root ? { root_id: root, thread_id: 'omt_' + root, parent_id: root } : {}),
      },
    },
    'test-lark',
    'bot',
  )!;
}

async function setup(f: Fixture) {
  const topics: string[] = [];
  const cards: { message: Incoming; view: ManagementView }[] = [];
  Object.assign(f.channel, {
    async createTopic(message: Incoming): Promise<Incoming> {
      const root = messageId();
      topics.push(root);
      return {
        ...message,
        replyTo: root,
        ownedTopicRoot: root,
        route: { ...message.route, thread: root },
      };
    },
    async sendManagement(message: Incoming, view: ManagementView) {
      cards.push({ message, view });
    },
  });
  const c = f.manager.continuity;
  const pair = c.pair({ account: f.channel.id });
  await c.handle(dm(pair.command));
  const link = c.confirm(pair.id, { sender: 'alice', conversation: 'chat-1' });
  const grant = (key: string) => {
    const { token } = c.preview(key, {
      link: link.id,
      scope: 'node',
      future: false,
      rights: ['send'],
      discover: false,
      notify: false,
    });
    return c.grant(key, { token });
  };
  const task = await f.manager.createDashboardTask({
    key: 'web',
    title: '订单接管',
    objective: '整理第一版规划',
    start: true,
  });
  await until(() => f.agent.inputs.length === 1);
  await f.manager.idle();
  const original = f.store.get(task.sessionId!)!;
  assert.ok(original.nativeId);
  grant(task.key);
  const checkCard = (root: string) => {
    assert.ok(
      cards.some(
        ({ message, view }) =>
          message.route.thread === root &&
          message.route.conversation === 'chat-1' &&
          view.text.includes('订单接管'),
      ),
      'Expected the task confirmation inside the requested Feishu topic',
    );
  };
  return { topics, cards, original, checkCard, grant };
}

test('a new Feishu topic reuses the authorized task without changing the main DM focus', async (t) => {
  const f = fixture();
  t.after(() => f.cleanup());
  const { topics, original, checkCard, grant } = await setup(f);
  const main = await f.manager.createDashboardTask({ key: 'main', title: '主对话计划' });
  grant(main.key);
  await f.manager.receive(dm('接管 主对话计划'));
  await f.manager.receive(dm(request));
  assert.equal(topics.length, 1);
  const root = topics[0]!;
  checkCard(root);
  await f.manager.receive(dm(request));
  assert.equal(topics.length, 1);
  assert.equal(f.agent.inputs.length, 1);
  assert.deepEqual(f.store.get(original.id), original);

  const turn = dm('列出原计划下一步', root);
  await f.manager.receive(turn);
  await f.manager.receive(turn);
  await until(() => f.agent.inputs.length === 2);
  await f.manager.idle();
  await f.manager.receive(dm('梳理主对话的交付时间'));
  await until(() => f.agent.inputs.length === 3);
  await f.manager.idle();
  assert.deepEqual(
    f.agent.inputs.map((run) => run.session.id),
    [original.id, original.id, main.sessionId],
  );
  assert.ok(f.agent.inputs[1]!.text.includes(turn.text));
  assert.equal(f.agent.inputs[1]!.session.nativeId, original.nativeId);
  assert.equal(f.store.get(original.id)!.currentStageId, original.currentStageId);
  assert.deepEqual(f.store.get(original.id)!.route, original.route);
  assert.equal(f.store.list().length, 2);
  assert.equal(f.store.taskRecords().length, 2);
});

test('a Feishu topic survives service restart and expiry of short-lived conversation focus', async (t) => {
  const f = fixture();
  let manager = f.manager;
  let store = f.store;
  t.after(async () => {
    await manager.close();
    store.close();
    rmSync(f.dir, { recursive: true, force: true });
  });
  const { topics, original } = await setup(f);
  await manager.receive(dm(request));
  assert.equal(topics.length, 1);
  await manager.close();
  store.close();
  const now = Date.now;
  t.mock.method(Date, 'now', () => now() + 16 * 60_000);
  store = new Store(f.config.dataDir);
  const agent = new FakeAgent();
  const channel = new FakeChannel();
  manager = new Manager(
    f.config,
    store,
    { codex: agent, claude: agent, opencode: agent, traecli: agent, agy: agent, pi: agent },
    new Map([[channel.id, channel]]),
  );
  await manager.receive(dm('补充交付清单', topics[0]));
  await until(() => agent.inputs.length === 1);
  await manager.idle();
  assert.equal(agent.inputs[0]!.session.id, original.id);
  assert.equal(agent.inputs[0]!.session.nativeId, original.nativeId);
  assert.equal(store.list().length, 1);
});

test('an empty Feishu topic can take over directly and cannot misroute messages after revocation', async (t) => {
  const f = fixture();
  t.after(() => f.cleanup());
  const { topics, cards, original, checkCard } = await setup(f);
  const root = messageId();
  await f.manager.receive(dm('接管 订单接管', root));
  checkCard(root);
  assert.equal(topics.length, 0);
  assert.equal(f.agent.inputs.length, 1);
  await f.manager.receive(dm('补充两项目标', root));
  await until(() => f.agent.inputs.length === 2);
  await f.manager.idle();
  assert.equal(f.agent.inputs[1]!.session.id, original.id);

  const c = f.manager.continuity;
  const entries = c.state().entries;
  assert.equal(entries.length, 1);
  const grant = entries[0]!;
  c.revoke(grant.id, { version: grant.version });
  cards.length = 0;
  await f.manager.receive(dm('授权撤销后的第一条消息', root));
  await f.manager.receive(dm('授权撤销后的第二条消息', root));
  await f.manager.idle();
  assert.equal(f.agent.inputs.length, 2);
  assert.equal(f.store.list().length, 1);
  assert.equal(f.store.taskRecords().length, 1);
  assert.equal(c.state().entries.length, 0);
  assert.doesNotMatch(JSON.stringify(cards.map(({ view }) => view)), /订单接管|整理第一版规划/);
});

test('same-name workbench targets need an explicit selection and expire when their grants change', async (t) => {
  const f = fixture();
  t.after(() => f.cleanup());
  const { cards, topics, grant } = await setup(f);
  const ids = new Map<string, string>();
  for (const name of ['订单管理', '客户管理']) {
    const parent = await f.manager.createDashboardTask({ key: randomUUID(), title: name });
    const child = await f.manager.createDashboardTask(
      { key: randomUUID(), title: '接口测试' },
      parent.key,
    );
    grant(parent.key);
    grant(child.key);
    ids.set(name, child.sessionId!);
  }
  await f.manager.receive(dm('在新话题中接管接口测试'));
  const choices = cards.at(-1)!.view;
  assert.match(choices.text, /订单管理/);
  assert.match(choices.text, /客户管理/);
  assert.equal(topics.length, 0);
  await f.manager.receive(dm('订单管理下的那个'));
  assert.equal(topics.length, 1);
  await f.manager.receive(dm('列出关键路径', topics[0]));
  await until(() => f.agent.inputs.length === 2);
  await f.manager.idle();
  assert.equal(f.agent.inputs[1]!.session.id, ids.get('订单管理'));
  await f.manager.receive(dm(choices.buttons[0]!.command));
  assert.equal(topics.length, 1);
  await f.manager.receive(dm('在新话题中接管接口测试'));
  const current = cards.at(-1)!.view;
  const grantToRemove = f.manager.continuity
    .state()
    .entries.find((e) => e.anchor === ids.get('客户管理'))!;
  f.manager.continuity.revoke(grantToRemove.id, { version: grantToRemove.version });
  const other = current.text.indexOf('客户管理') < current.text.indexOf('订单管理') ? 0 : 1;
  await f.manager.receive(dm(current.buttons[other]!.command));
  assert.equal(topics.length, 1);
  assert.equal(f.agent.inputs.length, 2);
});
test('unlinking a topic prevents queued instructions from running but does not stop ongoing work', async (t) => {
  const f = fixture();
  t.after(() => f.cleanup());
  const { cards, topics, original } = await setup(f);
  await f.manager.receive(dm(request));
  const root = topics[0]!;
  let release!: () => void;
  const hold = new Promise<void>((resolve) => {
    release = resolve;
  });
  f.agent.handler = async (run) => {
    await hold;
    run.hooks.text('已完成');
  };
  try {
    await f.manager.receive(dm('先处理第一条', root));
    await until(() => f.agent.inputs.length === 2);
    await f.manager.receive(dm('不要继续执行这条排队要求', root));
    assert.ok(f.store.taskJobs().some((j) => j.entry?.binding && j.state === 'pending'));
    await f.manager.receive(dm('我的接管入口'));
    const remove = cards.at(-1)!.view.buttons.find((b) => b.label.includes('解除'))!;
    await f.manager.receive(dm(remove.command));
    await f.manager.receive(dm(cards.at(-1)!.view.buttons[0]!.command));
    assert.match(cards.at(-1)!.view.text, /已解除/);
  } finally {
    release();
  }
  await f.manager.idle();
  await until(() => f.store.taskJobs().some((j) => j.entry?.binding && j.state === 'cancelled'));
  assert.equal(f.agent.inputs.length, 2);
  assert.equal(f.store.get(original.id)!.nativeId, original.nativeId);
  assert.equal(f.manager.continuity.state().entries.length, 1);
});

test('entry details distinguish a short-lived private focus from a persistent topic without exposing routes', async (t) => {
  const f = fixture();
  t.after(() => f.cleanup());
  const { original, topics } = await setup(f);
  const c = f.manager.continuity;
  const grant = () => c.entries('task:' + original.taskId).entries[0]!;
  assert.equal(grant().input, 'resume');
  await f.manager.receive(dm('接管 订单接管'));
  assert.equal(grant().input, 'direct');
  await f.manager.receive(dm(request));
  assert.equal(grant().input, 'direct');
  assert.equal(grant().locations.length, 1);
  assert.equal(grant().locations[0]!.label, '私聊话题');
  assert.ok(!JSON.stringify(grant()).includes(topics[0]!));
  assert.equal('origin' in grant(), false);
  const before = Date.now;
  t.mock.method(Date, 'now', () => before() + 16 * 60000);
  assert.equal(grant().input, 'resume');
  assert.equal(grant().locations.length, 1);
  c.revoke(grant().id, { version: grant().version });
  assert.deepEqual(c.entries('task:' + original.taskId).entries, []);
});

test('takeover by a user-edited title retains the existing task grant and native context', async (t) => {
  const f = fixture();
  t.after(() => f.cleanup());
  const { original, topics, cards } = await setup(f);
  const node = f.manager.taskCatalog().find((n) => n.sessionId === original.id)!;
  f.manager.renameDashboardTask(node.key, '视频去重计划', node.title);
  await f.manager.receive(dm('在新话题中接管视频去重计划'));
  assert.equal(topics.length, 1);
  assert.ok(
    cards.some(
      ({ message, view }) =>
        message.route.thread === topics[0] && view.text.includes('视频去重计划'),
    ),
  );
  assert.equal(f.store.get(original.id)?.nativeId, original.nativeId);
  assert.equal(f.agent.inputs.length, 1);
});
