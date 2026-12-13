import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test, type TestContext } from 'node:test';
import {
  LarkGroupTakeover,
  type GroupContext,
  type GroupTarget,
} from '../src/core/lark-group-takeover.js';
import { Store } from '../src/core/store.js';
import type { Channel, Incoming, Route } from '../src/core/types.js';

const dm: Route = {
  platform: 'lark',
  account: 'bot',
  sender: 'ou_owner',
  conversation: 'oc_private',
  thread: '',
};
const group: Route = { ...dm, conversation: 'oc_group_A' };
const msg: Incoming = {
  route: group,
  id: 'public-id',
  text: '接管 演示',
  managementOrigin: 'public-origin',
  groupMessage: { mentioned: true },
};
const privateMsg: Incoming = { route: dm, id: 'private-id', text: '', direct: true };
const target = (n: number): GroupTarget => ({
  sid: 'private-id-' + n,
  title: '演示' + n,
  version: 'v1',
  path: '客户项目',
  created: Date.now(),
  status: '待继续',
});
type Card = Parameters<GroupContext['deliver']>[1];
const prefix = '/tab work group-review ';
function args(view: Card, label: string) {
  const cmd = view.buttons.find((b) => b.label.startsWith(label))?.command;
  assert.ok(cmd?.startsWith(prefix), 'missing button ' + label + ' on ' + view.text);
  return cmd!.slice(prefix.length);
}
function setup(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'tab-group-'));
  const store = new Store(dir);
  t.after(() => {
    store.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const delivered: Parameters<GroupContext['deliver']>[] = [];
  const bindings: Parameters<GroupContext['bind']>[] = [];
  const members = [
    { id: dm.sender, name: '本人' },
    { id: 'ou_member1', name: '同名' },
    { id: 'ou_member2', name: '同名' },
    { id: 'ou_blocked', name: '受限' },
  ];
  const targets = [target(1)];
  const ctx: GroupContext = {
    store,
    channel: () => ({ larkChat: async () => ({ name: '项目群', members }) }) as Channel,
    allowed: (r) => r.sender !== 'ou_blocked',
    owner: () => dm,
    identity: () => 'identity-A',
    targets: async () => targets,
    bind: async (...parameters) => {
      bindings.push(parameters);
    },
    deliver: async (...parameters) => {
      delivered.push(parameters);
    },
  };
  const api = new LarkGroupTakeover(ctx);
  const request = async (r = group) => {
    const response = await api.request({ ...msg, route: r }, msg.text);
    assert.doesNotMatch(response.text, /演示|客户项目|private-id|同名|项目群|未找到/);
    assert.deepEqual(response.buttons, []);
    assert.match(response.text, /查看群接管申请/);
    return response;
  };
  const latest = () => delivered.at(-1)![1];
  const click = (card: Card, label: string) => api.review(privateMsg, args(card, label));
  return { store, api, ctx, targets, members, delivered, bindings, request, latest, click };
}

test('public result reveals no matching data, approval uses the sender’s private root only, and one click wins a race', async (t) => {
  const { request, latest, api, bindings, delivered, click } = setup(t);
  const response = await request();
  const card = latest();
  const code = response.text.match(/核对码 ([A-F0-9]{6})/)![1]!;
  assert.ok(card.text.includes(code));
  assert.match(card.text, /群聊主窗口/);
  assert.match(card.text, /项目群/);
  assert.match(card.text, /即使仅本人可操作，群成员也能看到群中指令、任务标题和回复/);
  assert.deepEqual(delivered[0]![0], {
    route: dm,
    id: delivered[0]![0].id,
    text: '',
    direct: true,
  });
  assert.notEqual(delivered[0]![0].id, msg.id);
  const approve = args(card, '仅本人');
  for (const origin of [
    msg,
    { ...privateMsg, quoted: true },
    ...[
      { ...dm, thread: 'other' },
      { ...dm, account: 'other' },
      { ...dm, sender: 'other' },
      { ...dm, conversation: 'other' },
    ].map((route) => ({ ...privateMsg, route })),
  ]) {
    const denied = await api.review(origin, approve);
    assert.doesNotMatch(denied.text, /演示|客户项目/);
  }
  assert.equal(bindings.length, 0);
  const replies = await Promise.all([click(card, '仅本人'), click(card, '仅本人')]);
  assert.equal(replies.filter((c) => c.text.includes('已接管')).length, 1);
  assert.equal(bindings.length, 1);
  assert.deepEqual(bindings[0]!.slice(0, 2), [dm, group]);
  assert.deepEqual(bindings[0]!.slice(3), ['owner', [], '项目群']);
});

test('multiple matches require picking an authorized task, then approving the exact new topic scope', async (t) => {
  const { api, targets, bindings, request, latest, click } = setup(t);
  targets.push(...[2, 3, 4, 5].map(target));
  const route = { ...group, thread: '@new' };
  await request(route);
  const first = latest();
  assert.match(first.text, /在群中新建话题/);
  assert.match(first.text, /请选择/);
  const token = args(first, '1.').split(' ')[0]!;
  for (const forged of ['owner', 'all', 'pick 4', 'pick -1', 'pick 0 trailing']) {
    assert.match((await api.review(privateMsg, token + ' ' + forged)).text, /失效/);
  }
  const last = await click(first, '下一页');
  const consent = await click(last, '5.');
  assert.match(consent.text, /演示5/);
  assert.match((await click(first, '1.')).text, /失效/);
  const warning = await click(consent, '全体成员');
  assert.match(warning.text, /允许名单/);
  assert.match(warning.text, /只向可信成员开放/);
  assert.equal(bindings.length, 0);
  await click(warning, '确认全体成员');
  assert.deepEqual(bindings[0]!.slice(1), [route, targets[4], 'all', [], '项目群']);
});

test('selected members use stable IDs, hide blocked users and are revalidated before binding', async (t) => {
  const { request, latest, click, bindings, members } = setup(t);
  const route = { ...group, thread: 'om_existing' };
  await request(route);
  assert.match(latest().text, /已有话题/);
  const list = await click(latest(), '指定成员');
  assert.match(list.text, /原会话的上下文和工具/);
  assert.deepEqual(
    list.buttons.map((b) => b.label),
    ['同名 · ember1', '同名 · ember2', '返回选择权限', '取消申请'],
  );
  const picked = await click(await click(list, '同名 · ember2'), '同名 · ember1');
  assert.match(picked.text, /ember1.*ember2/);
  await click(picked, '确认指定成员');
  assert.deepEqual(bindings[0]!.slice(3), ['selected', ['ou_member2', 'ou_member1'], '项目群']);
  await request();
  const second = await click(await click(latest(), '指定成员'), '同名 · ember1');
  members.splice(1, 1);
  assert.match((await click(second, '确认指定成员')).text, /无法核对/);
  assert.equal(bindings.length, 1);
});

test('a missing roster never expands access, and public responses are independent of private matches', async (t) => {
  const { ctx, request, latest, targets, click, bindings } = setup(t);
  ctx.channel = () => undefined;
  const positive = await request();
  const granted = latest();
  assert.match(granted.text, /未取得群名/);
  const missing = await click(granted, '指定成员');
  assert.match(missing.text, /没有可选成员/);
  assert.deepEqual(
    missing.buttons.map((b) => b.label),
    ['返回选择权限', '取消申请'],
  );
  targets.splice(0);
  const negative = await request();
  assert.equal(
    negative.text.replace(/[0-9A-F]{6}/, '*'),
    positive.text.replace(/[0-9A-F]{6}/, '*'),
  );
  assert.match(latest().text, /未找到/);
  assert.equal(bindings.length, 0);
});

test('reopen persisted approvals after delivery failure, with separate codes and cancellation per destination', async (t) => {
  const { ctx, request, bindings } = setup(t);
  ctx.deliver = async () => {
    throw Error('sensitive SDK error');
  };
  const first = await request();
  await request({ ...group, thread: 'om_another' });
  const restarted = new LarkGroupTakeover(ctx);
  const pending = await restarted.review(privateMsg, '');
  assert.equal(pending.buttons.length, 2);
  const code = first.text.match(/核对码 ([A-F0-9]{6})/)![1]!;
  const current = await restarted.review(privateMsg, args(pending, code));
  assert.match(current.text, /群聊主窗口/);
  assert.match((await restarted.review(privateMsg, args(current, '取消申请'))).text, /已取消/);
  assert.match((await restarted.review(privateMsg, args(current, '仅本人'))).text, /失效/);
  assert.match((await restarted.review(privateMsg, '')).text, /已有话题/);
  assert.equal(bindings.length, 0);
});

test('expiry, revoked identity, replacement requests and changes in authorization invalidate previous cards', async (t) => {
  const { ctx, request, api, bindings, latest, store, click, targets } = setup(t);
  await request();
  const original = latest();
  await request();
  assert.match((await click(original, '仅本人')).text, /失效/);
  const [{ id }] = store.continuityList<{ id: string }>('group-review') as [{ id: string }];
  const saved = store.continuityGet<Record<string, unknown>>('group-review', id)!;
  store.continuitySave('group-review', id, { ...saved, expires: Date.now() - 1 });
  assert.equal(api.hasPending(group), false);
  assert.match((await click(latest(), '仅本人')).text, /失效/);
  await request();
  ctx.identity = () => 'other';
  assert.match((await click(latest(), '仅本人')).text, /失效/);
  await request();
  targets[0]!.version = 'v2';
  assert.match((await click(latest(), '仅本人')).text, /授权已变化/);
  await request();
  ctx.owner = () => undefined;
  assert.equal(api.hasPending(group), false);
  assert.match((await click(latest(), '仅本人')).text, /失效/);
  assert.match((await api.request(msg, msg.text)).text, /关联工作台/);
  assert.equal(bindings.length, 0);
});

test('pending guard applies only to the applicant and original destination until cancellation or approval', async (t) => {
  const { api, request, latest, click } = setup(t);
  assert.equal(api.hasPending(group), false);
  await request();
  assert.equal(api.hasPending(group), true);
  for (const key of ['sender', 'thread', 'account', 'conversation']) {
    assert.equal(api.hasPending({ ...group, [key]: 'other' }), false);
  }
  const roster = await click(latest(), '指定成员');
  assert.equal(api.hasPending(group), true);
  await click(roster, '取消申请');
  assert.equal(api.hasPending(group), false);
  await request();
  await click(latest(), '仅本人');
  assert.equal(api.hasPending(group), false);
});
