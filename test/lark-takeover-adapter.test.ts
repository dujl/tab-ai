import assert from 'node:assert/strict';
import { test } from 'node:test';
import { LarkChannel } from '../src/channels/lark.js';
import { normalizeLark } from '../src/channels/normalize.js';
import { ManagementCards, larkManagementCard } from '../src/channels/management-cards.js';
import { managementView } from '../src/core/management-view.js';
import type { Route } from '../src/core/types.js';

const route: Route = {
  platform: 'lark',
  account: 'test',
  conversation: 'oc_group',
  sender: 'ou_alice',
  thread: 'om_root',
};
function fixture(im: object) {
  const channel = new LarkChannel(
    {
      type: 'lark',
      id: route.account,
      allowedUsers: [route.sender],
      appIdEnv: 'ID',
      appSecretEnv: 'SECRET',
      botOpenId: 'bot',
      domain: 'feishu',
    },
    () => 'fixture',
  );
  Object.assign(channel, { client: { im } });
  return channel;
}

test('only direct native topic replies get topicReply, without relaxing quote or mention checks', () => {
  const parse = (fields: object) =>
    normalizeLark(
      {
        sender: { sender_type: 'user', sender_id: { open_id: route.sender } },
        message: {
          message_id: 'om_reply',
          chat_id: route.conversation,
          chat_type: 'group',
          message_type: 'text',
          mentions: [{ key: '@bot', id: { open_id: 'bot' } }],
          content: '{"text":"@bot 继续"}',
          topicReply: true,
          ...fields,
        },
      },
      route.account,
      'bot',
    );
  const native = { thread_id: 'omt_thread', root_id: route.thread };
  const direct = parse({ ...native, parent_id: route.thread })!;
  assert.equal(direct.topicReply, true);
  assert.equal(direct.quoted, true);
  assert.deepEqual(direct.route, route);
  assert.equal(parse(native)?.topicReply, true);
  assert.equal(parse({ ...native, parent_id: '' })?.topicReply, true);
  assert.equal(parse({ ...native, mentions: [] }), undefined);
  const nested = parse({ ...native, parent_id: 'om_child' })!;
  assert.equal(nested.topicReply, undefined);
  assert.equal(nested.quoted, true);
  const mainQuote = parse({ root_id: route.thread, parent_id: route.thread })!;
  assert.equal(mainQuote.topicReply, undefined);
  assert.equal(mainQuote.quoted, true);
  assert.equal(mainQuote.route.thread, '');
  assert.equal(parse({ thread_id: 'omt_thread' })?.topicReply, undefined);
  assert.equal(parse({ ...native, message_id: route.thread })?.topicReply, undefined);
});

test('group lookup requests open IDs and retains distinct people with identical names', async () => {
  const path = { chat_id: route.conversation };
  const alice = { member_id: 'ou_alice', member_id_type: 'open_id', name: '小王' };
  const requests: unknown[] = [];
  const channel = fixture({
    chat: {
      get: async (request: unknown) => {
        assert.deepEqual(request, { path });
        return { code: 0, data: { name: '产品组' } };
      },
    },
    chatMembers: {
      get: async (request: unknown) => {
        requests.push(request);
        return {
          code: 0,
          data:
            requests.length === 1
              ? { items: [alice], has_more: true, page_token: 'next' }
              : { items: [alice, { ...alice, member_id: 'ou_bob' }], has_more: false },
        };
      },
    },
  });
  assert.deepEqual(await channel.larkChat(route.conversation), {
    name: '产品组',
    members: [
      { id: 'ou_alice', name: '小王' },
      { id: 'ou_bob', name: '小王' },
    ],
  });
  const params = { member_id_type: 'open_id', page_size: 100 };
  assert.deepEqual(requests, [
    { path, params },
    { path, params: { ...params, page_token: 'next' } },
  ]);
});

test('incomplete, unauthorized and slow lookups degrade independently without exposing errors', async (t) => {
  const denied = {
    get: async () => {
      throw new Error('sensitive request header');
    },
  };
  const chat = { get: async () => ({ code: 0, data: { name: '产品组' } }) };
  const chatMembers = { get: async () => ({ code: 0, data: { items: [] } }) };
  assert.deepEqual(await fixture({ chat: denied, chatMembers }).larkChat('oc_group'), {
    members: [],
  });
  assert.deepEqual(await fixture({ chat, chatMembers: denied }).larkChat('oc_group'), {
    name: '产品组',
  });
  let requests = 0;
  const partial = fixture({
    chat,
    chatMembers: {
      get: async () => ({
        code: 0,
        data: {
          items: [{ member_id: 'ou_a', name: '小王' }],
          has_more: true,
          page_token: String(++requests),
        },
      }),
    },
  });
  assert.deepEqual(await partial.larkChat('oc_group'), { name: '产品组' });
  assert.equal(requests, 5);
  const stalled = fixture({ chat, chatMembers: { get: () => new Promise(() => {}) } });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const pending = stalled.larkChat('oc_group');
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(5000);
  assert.deepEqual(await pending, { name: '产品组' });
});

test('new group topic receives its management card under its root, with a route-scoped link', async () => {
  const calls: {
    data: { receive_id?: string; msg_type: string; reply_in_thread?: boolean };
    path?: object;
  }[] = [];
  const channel = fixture({
    message: {
      create: async (request: (typeof calls)[number]) => {
        calls.push(request);
        return { code: 0, data: { message_id: route.thread } };
      },
      reply: async (request: (typeof calls)[number]) => {
        calls.push(request);
        return { code: 0, data: { message_id: 'om_card' } };
      },
      get: async ({ path }: { path: { message_id: string } }) => ({
        code: 0,
        data: {
          items: [
            { message_id: path.message_id, chat_id: route.conversation, thread_id: 'omt_thread' },
          ],
        },
      }),
    },
  });
  const topic = await channel.createTopic(
    {
      id: 'om_request',
      text: '',
      route: { ...route, thread: '' },
      groupMessage: { mentioned: true },
    },
    '订单接管',
  );
  assert.deepEqual(topic.route, route);
  await channel.sendManagement(
    { id: 'om_status', text: '', route: topic.route },
    managementView('work', '已接管', undefined, [], false),
  );
  assert.equal(calls.length, 2);
  assert.equal(calls[0]?.data.receive_id, route.conversation);
  assert.equal(calls[1]?.data.msg_type, 'interactive');
  assert.equal(calls[1]?.data.reply_in_thread, true);
  assert.deepEqual(calls[1]?.path, { message_id: route.thread });
  const url = new URL((await channel.larkTopicUrl(route))!);
  assert.equal(url.origin, 'https://applink.feishu.cn');
  assert.equal(url.searchParams.get('open_chat_id'), route.conversation);
  assert.equal(url.searchParams.get('open_thread_id'), 'omt_thread');
  assert.equal(await channel.larkTopicUrl({ ...route, conversation: 'oc_other' }), undefined);
  assert.equal(await channel.larkTopicUrl({ ...route, account: 'other' }), undefined);
});

test('approved topic links open directly and group cards do not offer private task switching', () => {
  const registry = new ManagementCards();
  const good =
    'https://applink.feishu.cn/client/thread/open?open_chat_id=oc_group&open_thread_id=omt_test';
  for (const topicUrl of [good, 'https://example.com/client/thread/open?topic=om_test']) {
    const view = managementView(
      'work',
      '已接管',
      undefined,
      [{ label: '进入话题', topicUrl, command: '/tab work bound list' }],
      false,
    );
    const card = registry.open(
      { id: 'fixture', text: '', route, groupMessage: { mentioned: true } },
      view,
    );
    const ui = JSON.stringify(larkManagementCard(card));
    assert.match(ui, /群内请 @机器人/);
    assert.doesNotMatch(ui, /发「我的任务」/);
    assert.equal(ui.includes('"default_url":"' + topicUrl + '"'), topicUrl === good);
  }
});
