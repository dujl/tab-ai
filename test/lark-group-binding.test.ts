import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import {
  larkManagementAction,
  ManagementCards,
  type ManagementCard,
} from '../src/channels/management-cards.js';
import { normalizeLark } from '../src/channels/normalize.js';
import { managementActions } from '../src/core/management-view.js';
import type { Incoming, ManagementView } from '../src/core/types.js';
import { fixture, until } from './helpers.js';

const groupId = 'oc_product';
const dmId = 'oc_private';
const id = () => 'om_' + randomUUID();
function message(
  text: string,
  { sender = 'alice', chat = groupId, root = '', parent = '', mention = true } = {},
): Incoming {
  const direct = chat === dmId;
  const addressed = !direct && mention;
  return normalizeLark(
    {
      sender: { sender_type: 'user', sender_id: { open_id: sender } },
      message: {
        message_id: id(),
        chat_id: chat,
        chat_type: direct ? 'p2p' : 'group',
        message_type: 'text',
        content: JSON.stringify({ text: addressed ? '@bot ' + text : text }),
        ...(addressed ? { mentions: [{ key: '@bot', id: { open_id: 'bot' } }] } : {}),
        ...(root ? { root_id: root, parent_id: parent || root, thread_id: 'omt_' + root } : {}),
      },
    },
    'test-lark',
    'bot',
    { [groupId]: 'auto' },
  )!;
}

async function setup(t: TestContext) {
  const f = fixture();
  t.after(() => f.cleanup());
  const { manager, channel, store } = f;
  // Exercise the stricter @ requirement even in a group configured for auto-reply.
  Object.assign(f.config.channels[0]!, { groupModes: { [groupId]: 'auto' } });
  const registry = new ManagementCards();
  const cards: ManagementCard[] = [];
  const topics: string[] = [];
  Object.assign(channel, {
    onManagementAction(handler: typeof registry.handler, authorize: typeof registry.authorize) {
      registry.handler = handler;
      registry.authorize = authorize;
    },
    async sendManagement(msg: Incoming, view: ManagementView) {
      const card = registry.open(msg, view);
      card.messageId = id();
      cards.push(card);
    },
    async larkChat() {
      return {
        name: '产品组',
        members: [
          { id: 'alice', name: '小王' },
          { id: 'bob', name: '小李' },
          { id: 'carol', name: '小赵' },
        ],
      };
    },
    async createTopic(msg: Incoming) {
      const root = id();
      topics.push(root);
      return { ...msg, replyTo: root, ownedTopicRoot: root, route: { ...msg.route, thread: root } };
    },
  });
  manager.registerChannel(channel);
  const c = manager.continuity;
  const pair = c.pair({ account: channel.id });
  await c.handle(message(pair.command, { chat: dmId }));
  const link = c.confirm(pair.id, { sender: 'alice', conversation: dmId });
  const parent = await manager.createDashboardTask({
    key: 'web',
    title: '订单上线',
    objective: '私密预算明细',
  });
  const child = await manager.createDashboardTask({ key: 'qa', title: '回归验证' }, parent.key);
  store.event(parent.sessionId!, 'response', '私密历史回复');
  const grant = (key: string) => {
    const preview = c.preview(key, {
      link: link.id,
      scope: 'node',
      future: false,
      discover: false,
      notify: false,
      rights: ['send'],
    });
    return c.grant(key, { token: preview.token });
  };
  const parentGrant = grant(parent.key);
  const latest = (chat = dmId, root = '') => {
    const found = cards.findLast(
      ({ message: m }) => m.route.conversation === chat && m.route.thread === root,
    );
    assert.ok(found, 'Missing card in ' + chat + '/' + root);
    return found;
  };
  const press = (card: ManagementCard, label: RegExp, actor = 'alice') => {
    const index = managementActions(card.view).findIndex((v) => label.test(v.label));
    assert.ok(index >= 0, 'Missing ' + label + ' on ' + JSON.stringify(card.view));
    return larkManagementAction(registry, {
      operator: { open_id: actor },
      context: { open_chat_id: card.message.route.conversation, open_message_id: card.messageId },
      action: { value: { kind: 'management', id: card.id, key: String(index) } },
    });
  };
  const click = async (card: ManagementCard, label: RegExp) => {
    const result = press(card, label);
    assert.ok(result.ok && result.run, result.message);
    await result.run();
  };
  const request = async (text: string, root = '') => {
    const start = cards.length;
    await manager.receive(message(text, { root }));
    const review = latest();
    assert.ok(cards.indexOf(review) >= start);
    assert.equal(review.message.direct, true);
    assert.equal(review.message.route.sender, 'alice');
    assert.match(review.view.text, /产品组/);
    const notice = latest(groupId, root);
    const code = /核对码 ([A-F0-9]{6})/.exec(notice.view.text)?.[1];
    assert.ok(code && review.view.text.includes(code));
    assert.doesNotMatch(JSON.stringify(notice.view), /订单上线|回归验证|私密|group-review/);
    return review;
  };
  return { ...f, cards, topics, parent, child, parentGrant, grant, request, latest, press, click };
}

test('Feishu group takeover needs private owner approval and @, and revoked cards cannot resume work', async (t) => {
  const f = await setup(t);
  const { manager, agent, latest, press, click } = f;
  const review = await f.request('接管 订单上线');
  assert.match(review.view.text, /订单上线/);
  assert.doesNotMatch(review.view.text, /回归验证|私密/);
  assert.equal(press(review, /仅本人/, 'bob').ok, false);
  await click(review, /仅本人/);
  const bound = latest(groupId);
  assert.match(bound.view.text, /已接管.*订单上线/);
  assert.equal(press(bound, /查看进展/, 'bob').ok, false);
  await click(bound, /查看进展/);
  assert.doesNotMatch(JSON.stringify(latest(groupId).view), /私密|回归验证/);

  await manager.receive(message('不带提及的群聊', { mention: false }));
  await manager.receive(message('按我的要求修改订单', { sender: 'bob' }));
  await manager.idle();
  assert.equal(agent.inputs.length, 0);
  const turn = message('整理订单里程碑');
  await manager.receive(turn);
  await manager.receive(turn);
  assert.match(latest(groupId).view.text, /已提交给.*订单上线/);
  await until(() => agent.inputs.length === 1);
  await manager.idle();
  assert.equal(agent.inputs[0]!.session.id, f.parent.sessionId);
  assert.ok(agent.inputs[0]!.text.includes(turn.text));
  assert.equal(f.store.list().length, 2);

  manager.continuity.revoke(f.parentGrant.id, { version: f.parentGrant.version });
  f.cards.length = 0;
  f.channel.sent.length = 0;
  await click(bound, /查看进展/);
  await manager.receive(message('撤销后的跟进'));
  await manager.receive(message('再发一次', { sender: 'bob' }));
  await manager.idle();
  assert.equal(agent.inputs.length, 1);
  assert.equal(f.store.list().length, 2);
  assert.equal(manager.continuity.state().entries.length, 0);
  const replies = [...f.cards.map((c) => c.view.text), ...f.channel.sent.map((m) => m.text)];
  assert.doesNotMatch(replies.join('\n'), /私密|订单上线|回归验证|里程碑/);
});

test('a group main chat and a new topic independently drive parent and child with different actors', async (t) => {
  const f = await setup(t);
  const { manager, agent, latest, click, topics } = f;
  f.grant(f.child.key);
  await click(await f.request('接管 订单上线'), /仅本人/);
  const review = await f.request('在新话题中接管 回归验证');
  assert.match(review.view.text, /在群中新建话题/);
  await click(review, /指定成员/);
  assert.doesNotMatch(JSON.stringify(latest().view.buttons), /小赵|小王/);
  await click(latest(), /小李/);
  assert.equal(topics.length, 0);
  await click(latest(), /确认指定成员/);
  assert.equal(topics.length, 1);
  const root = topics[0]!;
  const topic = latest(groupId, root);
  assert.match(topic.view.text, /已接管.*回归验证/);
  assert.doesNotMatch(topic.view.text, /订单上线|私密/);
  assert.equal(agent.inputs.length, 0);
  await manager.receive(message('不能驱动父任务', { sender: 'bob' }));
  await manager.receive(message('整理回归矩阵', { sender: 'bob', root }));
  assert.match(latest(groupId, root).view.text, /已提交给.*回归验证/);
  await until(() => agent.inputs.length === 1);
  await manager.idle();
  await manager.receive(message('整理上线步骤'));
  await until(() => agent.inputs.length === 2);
  await manager.idle();
  assert.deepEqual(
    agent.inputs.map((run) => run.session.id),
    [f.child.sessionId, f.parent.sessionId],
  );
  assert.match(agent.inputs[0]!.text, /整理回归矩阵/);
  assert.match(agent.inputs[1]!.text, /整理上线步骤/);
  assert.equal(f.store.taskRecord(f.child.taskId!)!.parentId, f.parent.taskId);
  assert.equal(f.store.taskRecords().length, 2);
  assert.equal(f.store.list().length, 2);
});

test('two existing group topics stay isolated when one is unlinked or a nested reply is quoted', async (t) => {
  const f = await setup(t);
  const { manager, agent, latest, click } = f;
  f.grant(f.child.key);
  const first = id(),
    second = id();
  await click(await f.request('在这个话题接管 订单上线', first), /仅本人/);
  const parentCard = latest(groupId, first);
  await click(await f.request('接管 回归验证', second), /仅本人/);
  const childCard = latest(groupId, second);
  assert.equal(f.topics.length, 0);
  assert.match(parentCard.view.text, /已接管.*订单上线/);
  assert.match(childCard.view.text, /已接管.*回归验证/);
  await manager.receive(message('这是一条引用回复', { root: first, parent: id() }));
  assert.match(latest(groupId, first).view.text, /未提交/);
  await manager.receive(message('解除群接管', { root: first, sender: 'bob' }));
  assert.doesNotMatch(JSON.stringify(latest(groupId, first).view), /确认解除|订单上线/);
  await click(parentCard, /解除群接管/);
  await click(latest(groupId, first), /确认解除/);
  assert.match(latest(groupId, first).view.text, /已解除/);
  await click(parentCard, /查看进展/);
  assert.doesNotMatch(latest(groupId, first).view.text, /订单上线|回归验证|私密/);
  await click(childCard, /查看进展/);
  assert.match(latest(groupId, second).view.text, /回归验证/);
  await manager.receive(message('列出冒烟用例', { root: second }));
  await until(() => agent.inputs.length === 1);
  await manager.idle();
  assert.equal(agent.inputs[0]!.session.id, f.child.sessionId);
  assert.match(agent.inputs[0]!.text, /列出冒烟用例/);
  assert.equal(manager.continuity.state().entries.length, 2);
  assert.equal(f.store.list().length, 2);
});

test('pending instructions and management requests cannot turn into agent work or leak sibling tasks', async (t) => {
  const f = await setup(t);
  const review = await f.request('接管 订单上线');
  await f.manager.receive(message('请马上执行'));
  assert.match(f.latest(groupId).view.text, /未提交/);
  await f.click(review, /仅本人/);
  for (const instruction of ['我的任务', '暂停任务', '关联工作台', '查看子任务']) {
    await f.manager.receive(message(instruction));
    assert.doesNotMatch(f.latest(groupId).view.text, /回归验证|私密/);
  }
  await f.manager.idle();
  assert.equal(f.agent.inputs.length, 0);
  assert.equal(f.store.list().length, 2);
});
test('approval cannot displace a different group member’s existing native session', async (t) => {
  const f = await setup(t);
  const original = f.store.create(message('test', { sender: 'bob' }).route, 'codex', f.dir);
  original.nativeId = 'original';
  f.store.save(original);
  const review = await f.request('接管 订单上线');
  await f.click(review, /仅本人/);
  assert.match(f.latest().view.text, /未能确认/);
  assert.equal(f.store.continuityList('lark-binding').length, 0);
  assert.equal(f.store.current(original.route)?.id, original.id);
});

test('workbench counts approved group locations only and hides roster IDs, routes and callback tokens', async (t) => {
  const f = await setup(t);
  const view = () => f.manager.continuity.entries(f.parent.key).entries[0]!;
  const review = await f.request('接管 订单上线');
  assert.equal(view().locations.length, 0);
  await f.click(review, /指定成员/);
  await f.click(f.latest(), /小李/);
  await f.click(f.latest(), /确认指定成员/);
  const places = view().locations;
  assert.equal(places.length, 1);
  assert.match(places[0]!.label, /产品组.*群聊主窗口/);
  assert.match(places[0]!.scope, /指定.*1/);
  assert.doesNotMatch(
    JSON.stringify(places),
    /oc_product|oc_private|bob|alice|小李|group-review|私密预算/,
  );
  const group = f.latest(groupId);
  await f.click(group, /解除群接管/);
  await f.click(f.latest(groupId), /确认解除/);
  assert.equal(view().locations.length, 0);
  assert.equal(view().active, true);
});
