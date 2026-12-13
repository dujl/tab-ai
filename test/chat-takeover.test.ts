import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, incoming, until } from './helpers.js';
import { createDashboard } from '../src/web/server.js';
import { clues, intent } from '../src/core/chat-takeover.js';
import type { Incoming, ManagementButton } from '../src/core/types.js';

const phrase = '帮我接管刚才在电脑上创建的订单任务';
const dm = (text: string, who = 'alice'): Incoming => ({
  ...incoming(text, who, ''),
  direct: true,
});
const work = (args: string, who = 'alice') => dm('/tab work ' + args, who);
const click = (c: { buttons: ManagementButton[] }, start: string, who = 'alice') => {
  const b = c.buttons.find((b) => b.label.startsWith(start));
  assert.ok(b, JSON.stringify(c));
  return dm(b.command, who);
};
type Fixture = ReturnType<typeof fixture>;
async function personal(f: Fixture, approve = false) {
  const c = f.manager.continuity;
  const id = c.pair({ account: f.channel.id }).id;
  await c.handle(work('pair ' + id));
  const l = c.confirm(id, { sender: 'alice', conversation: 'chat-1' });
  return c.policy(l.id, { version: null, workspace: 'default', approve });
}
const run = (name: string, fn: (f: Fixture) => Promise<void>) =>
  test(name, async () => {
    const f = fixture();
    try {
      await fn(f);
    } finally {
      await f.cleanup();
    }
  });

run(
  'a single authorized workbench match continues the original native session immediately in Feishu',
  async (f) => {
    const m = f.manager,
      c = m.continuity;
    await personal(f);
    const t = await m.createDashboardTask({
      key: 'root',
      title: '订单接管',
      objective: '整理第一版规划',
      start: true,
    });
    await until(() => f.agent.inputs.length === 1);
    await m.idle();
    const original = f.store.get(t.sessionId!)!;
    assert.ok(original.nativeId);
    assert.equal(f.channel.sent.length, 0);
    await m.receive(dm(phrase));
    const result = f.channel.sent.at(-1)!.text;
    assert.match(result, /已接手/);
    assert.doesNotMatch(result, /最近回复|整理第一版|\/tab work take /);
    await assert.rejects(c.handle(work('open ' + original.id, 'bob')));
    const grants = c.state().entries;
    assert.equal(grants.length, 1);
    assert.deepEqual(grants[0]!.rights, ['send']);
    assert.equal(grants[0]!.notify, false);
    assert.equal(f.agent.inputs.length, 1);
    assert.deepEqual(f.store.get(original.id), original);
    assert.match(result, /当前对话 → 订单接管/);
    assert.match(result, /退出连续对话/);
    const next = dm('逐条列出第二步');
    await m.receive(next);
    await m.receive(next);
    await until(() => f.agent.inputs.length === 2);
    await m.idle();
    assert.equal(f.agent.inputs[1]!.session.id, original.id);
    assert.equal(f.agent.inputs[1]!.session.nativeId, original.nativeId);
    assert.equal(f.store.get(original.id)!.currentStageId, original.currentStageId);
    assert.deepEqual(f.store.get(original.id)!.route, original.route);
    assert.equal(f.store.list().length, 1);
    assert.equal(f.store.taskRecords().length, 1);
    assert.equal(c.state().deliveries.length, 0);
    await m.receive(dm('退出连续对话'));
    await m.receive(dm('补充一句'));
    assert.match(f.channel.sent.at(-1)!.text, /未发送/);
    assert.equal(f.agent.inputs.length, 2);
    assert.equal(f.store.list().length, 1);
  },
);
run(
  'legacy verification can be requested from an unpaired DM, independently approved and resumed without a web client',
  async (f) => {
    const m = f.manager,
      c = m.continuity;
    const t = await m.createDashboardTask({ key: 'old', title: '订单接管' });
    const hidden = await m.createDashboardTask({
      key: 'hidden',
      title: '独立秘密',
      chatAccess: 'private',
    });
    const child = await m.createDashboardTask({ key: 'child', title: '秘密下级' }, hidden.key);
    const offer = await c.handle(work('takeover ' + phrase));
    assert.doesNotMatch(offer.text, /订单接管|秘密/);
    const pending = await c.handle(click(offer, '申请关联'));
    assert.match(pending.text, /没有可验证的第二个私聊，无需切换机器人/);
    assert.doesNotMatch(pending.text, /work verify|另一[个台]/);
    assert.match(pending.text, /聊天接续 → 待验证/);
    const again = await c.handle(click(pending, '查看申请状态'));
    assert.match(again.text, /管理员还没有批准/);
    assert.match(again.text, /申请剩余/);
    await m.receive(dm('查看申请'));
    assert.match(f.channel.sent.at(-1)!.text, /管理员还没有批准/);
    const v = c.state().requests[0]!;
    assert.equal(c.state().links.length, 0);
    assert.equal(c.targets(v.id).length, 1);
    const check = click(pending, '查看申请状态');
    await assert.rejects(c.handle({ ...check, route: { ...check.route, thread: 'other' } }));
    const approval = { sender: 'alice', conversation: 'chat-1', phrase: v.phrase, key: t.key };
    assert.throws(() => c.decide(v.id, { ...approval, phrase: 'other' }));
    assert.throws(() => c.decide(v.id, { ...approval, key: child.key }));
    assert.throws(() => c.decide(v.id, { ...approval, key: hidden.key }));
    c.decide(v.id, approval);
    assert.throws(() => c.decide(v.id, approval));
    assert.equal(c.state().entries[0]!.active, false);
    const target = await c.handle(check);
    assert.match(target.text, /订单接管/);
    const ok = await c.handle(click(target, '继续对话'));
    assert.match(ok.text, /已接手/);
    assert.equal(c.state().entries[0]!.anchor, t.sessionId);
    assert.equal(c.state().links[0]!.personal, undefined);
    assert.equal(f.agent.inputs.length, 0);
    assert.equal(f.channel.sent.length, 1);
  },
);
run(
  'independent chat verification requires delegated authority, a different endpoint and a scoped exact target',
  async (f) => {
    const m = f.manager,
      c = m.continuity;
    await m.createDashboardTask({ key: 'old', title: '订单接管' });
    const l = await personal(f);
    const offer = await c.handle(work('takeover ' + phrase, 'bob'));
    const wait = await c.handle(click(offer, '申请关联', 'bob'));
    const v = c.state().requests[0]!,
      cmd = 'verify ' + v.id + ' 订单接管';
    await assert.rejects(c.handle(work(cmd)));
    c.policy(l.id, { workspace: 'default', version: l.personal!.version, approve: true });
    const status = await c.handle(click(wait, '查看申请状态', 'bob'));
    assert.match(status.text, /可用的验证入口 · 飞书「.+」/);
    assert.match(status.text, new RegExp('work verify ' + v.id));
    const decision = await c.handle(work(cmd));
    await assert.rejects(c.handle(click(decision, '批准', 'bob')));
    await c.handle(click(decision, '批准'));
    assert.match((await c.handle(click(wait, '查看申请状态', 'bob'))).text, /订单接管/);
    await assert.rejects(c.handle(click(decision, '批准')));
    assert.equal(c.state().links.length, 2);
  },
);
run(
  'activity displays current labels without rewriting stored events or task titles',
  async (f) => {
    const c = f.manager.continuity;
    const task = await f.manager.createDashboardTask({ key: 'root', title: '订单' });
    c.record(task.sessionId!, '工作台', '已接入手机');
    c.record(task.sessionId!, 'lark', '已在「订单」下创建「手机测试」，等待首条要求');
    const labels = c.state().activity.map((event) => event.summary);
    assert.deepEqual(labels, ['已在「订单」下创建「手机测试」，等待首条要求', '已接入私聊']);
    assert.equal(f.store.continuityList<{ summary: string }>('activity')[1]?.summary, '已接入手机');
  },
);

run('chat access preserves older clients, stored exclusions and private subtrees', async (f) => {
  const m = f.manager,
    c = m.continuity;
  const link = await personal(f);
  const old = { key: 'old', title: '历史任务' };
  const root = await m.createDashboardTask({ ...old, mobile: 'private' });
  assert.equal(c.entries(root.key).private, true);
  const retry = await m.createDashboardTask({ ...old, chatAccess: 'personal' });
  assert.equal(retry.key, root.key);
  const child = await m.createDashboardTask({ key: 'sub', title: '子任务' }, root.key);
  assert.equal(c.entries(child.key).private, true);
  assert.deepEqual(c.entries(child.key).personal, []);
  assert.equal(
    f.store.continuityGet<{ private: boolean }>('mobile-root', root.taskId!)?.private,
    true,
  );

  const task = { key: 'current', title: '订单核对' };
  await assert.rejects(
    m.createDashboardTask({ ...task, mobile: 'private', chatAccess: 'personal' }),
    /策略冲突/,
  );
  await assert.rejects(
    m.createDashboardTask({ ...task, chatAccess: 'manual', discoverLink: link.id }),
    /独立的工作台任务/,
  );
  await assert.rejects(
    m.createDashboardTask({ ...task, chatAccess: 'personal' }, root.key),
    /独立的工作台任务/,
  );
  const current = await m.createDashboardTask({ ...task, chatAccess: 'personal' });
  assert.deepEqual(c.entries(current.key).personal, [link.id]);
  const { token } = c.preview(current.key, {
    link: link.id,
    scope: 'node',
    future: false,
    discover: true,
    notify: false,
    rights: ['send'],
  });
  const grant = c.grant(current.key, { token });
  c.revoke(grant.id, { version: grant.version });
  assert.equal(f.store.continuityList('mobile-deny').length, 1);
  await m.createDashboardTask({ ...task, mobile: 'personal' });
  assert.deepEqual(c.entries(current.key).personal, []);
  assert.deepEqual(c.entries(current.key).entries, []);
  assert.equal(f.agent.inputs.length, 0);
});

run(
  'policy dates, creation retries, group, allowlist and private branches never reveal old or excluded content',
  async (f) => {
    const m = f.manager,
      c = m.continuity;
    const prior = { key: 'before', title: '此前资料' };
    await m.createDashboardTask(prior);
    const l = await personal(f);
    await m.createDashboardTask(prior);
    const n = await m.createDashboardTask({ key: 'n', title: '订单接管', chatAccess: 'personal' });
    const hidden = await m.createDashboardTask({ key: 'p', title: '秘密', chatAccess: 'private' });
    const child = await m.createDashboardTask({ key: 'q', title: '秘密下级' }, hidden.key);
    assert.equal(c.entries(child.key).eligible, false);
    assert.throws(() =>
      c.preview(hidden.key, {
        link: l.id,
        scope: 'node',
        future: false,
        discover: true,
        rights: ['send'],
        notify: false,
      }),
    );
    assert.doesNotMatch((await c.handle(work('takeover'))).text, /此前资料|秘密/);
    const msg = work('takeover ' + phrase);
    await m.receive({ ...dm(phrase), direct: false, groupMessage: { mentioned: true } });
    assert.doesNotMatch(f.channel.sent.at(-1)!.text, /订单接管/);
    assert.equal(f.agent.inputs.length, 0);
    assert.equal(c.routeInput({ ...dm(phrase), quoted: true }), undefined);
    assert.equal(
      c.routeInput({ ...dm(phrase), attachments: [{ key: 'x', type: 'file', name: 'x' }] }),
      undefined,
    );
    const offer = await c.handle(msg);
    const take = click(offer, '继续对话');
    await assert.rejects(c.handle({ ...take, route: { ...take.route, conversation: 'other' } }));
    await assert.rejects(c.handle(work('open ' + n.sessionId)));
    c.policy(l.id, { workspace: null, version: l.personal!.version });
    await assert.rejects(c.handle(take));
    c.policy(l.id, { workspace: 'default', version: null });
    assert.doesNotMatch((await c.handle(msg)).text, /订单接管/);
  },
);

run(
  'takeover filters by creation time, shows ties and only uses allowed title and goal fields',
  async (f) => {
    const m = f.manager,
      c = m.continuity;
    await personal(f);
    const target = await m.createDashboardTask({
      key: 'root',
      title: '支付回调',
      objective: '核查业务系统发生的重复扣款',
    });
    const old = await m.createDashboardTask({ key: 'now', title: '历史事项' });
    const r = f.store.taskRecord(old.taskId!)!;
    r.createdAt -= 50 * 60000;
    f.store.saveTask(r);
    f.store.event(target.sessionId!, 'response', '敏感材料');
    f.store.searchMessages = () => {
      throw Error('unexpected history query');
    };
    const card = await c.handle(work('takeover 我之前让你研究过重复扣款的问题，继续那个任务'));
    assert.match(card.text, /支付回调/);
    assert.doesNotMatch((await c.handle(work('takeover 敏感材料'))).text, /支付回调/);
    assert.doesNotMatch(
      (await c.handle(work('takeover 刚才在电脑上创建的所有任务'))).text,
      /历史事项/,
    );
    const missing = await c.handle(work('takeover 刚才的历史事项'));
    click(missing, '扩大到今天');
    for (let i = 0; i < 4; i++)
      await m.createDashboardTask({ key: 'duplicate' + i, title: '订单接管' });
    const choices = await c.handle(work('takeover ' + phrase));
    assert.equal(choices.text.match(/订单接管/g)?.length, 3);
    assert.doesNotMatch(choices.text, /继续对话/);
    const more = await c.handle(click(choices, '查看更多'));
    assert.equal(more.text.match(/订单接管/g)?.length, 1);
    const choose = await c.handle(dm(more.buttons[0]!.command));
    const stale = click(choose, '继续对话');
    await c.handle(click(choose, '取消'));
    await assert.rejects(c.handle(stale));
    assert.equal(c.state().entries.length, 0);
  },
);
run(
  'explicit branch extension and future children respect real ancestry, exclusions, revocation and old tickets',
  async (f) => {
    const m = f.manager,
      c = m.continuity;
    await personal(f);
    const root = await m.createDashboardTask({ key: 'parent', title: '上级订单' });
    const node = await m.createDashboardTask({ key: 'pay', title: '支付回调' }, root.key);
    const child = await m.createDashboardTask({ key: 'retry', title: '并发重试' }, node.key);
    const other = await m.createDashboardTask({ key: 'refund', title: '退款' }, root.key);
    const card = await c.handle(work('takeover 支付回调'));
    const acquired = await c.handle(click(card, '继续对话'));
    assert.doesNotMatch(acquired.text, /上级订单|退款|并发重试/);
    assert.equal(c.entries(root.key).entries.length, 0);
    await assert.rejects(c.handle(work('child ' + node.sessionId + ' 新增项')));
    const branch = await c.handle(click(acquired, '接手当前分支'));
    assert.match(branch.text, /并发重试/);
    assert.doesNotMatch(branch.text, /退款/);
    const expanded = await c.handle(click(branch, '包含未来下级'));
    await c.handle(click(expanded, '确认接手分支'));
    const next = await m.createDashboardTask({ key: 'new', title: '新的下级' }, node.key);
    assert.equal(c.entries(next.key).entries.length, 1);
    assert.equal(c.entries(other.key).entries.length, 0);
    const g = c.state().entries[0]!;
    c.revoke(g.id, { version: g.version, exclude: child.sessionId });
    assert.doesNotMatch((await c.handle(work('takeover 并发重试'))).text, /并发重试/);
    const remove = await c.handle(work('remove ' + node.sessionId));
    await c.handle(click(remove, '确认移除'));
    assert.doesNotMatch((await c.handle(work('takeover 支付回调'))).text, /支付回调/);
    await assert.rejects(c.handle(click(card, '继续对话')));
    assert.equal(c.entries(other.key).personal.length, 1);
  },
);
run(
  'mixed requests retain an unsent draft, and a changed workbench version requires a new explicit send',
  async (f) => {
    const m = f.manager,
      c = m.continuity;
    await personal(f);
    const n = await m.createDashboardTask({ key: 'root', title: '订单接管' });
    const offer = await c.handle(work('takeover 接管订单任务并继续执行第二步'));
    const acquired = await c.handle(click(offer, '确认接手'));
    const form = acquired.buttons.find((b) => b.draft)!;
    assert.equal(form.draft, '继续执行第二步');
    assert.equal(f.agent.inputs.length, 0);
    const task = f.store.taskRecord(n.taskId!)!;
    task.objective = '先验证';
    f.store.saveTask(task);
    const send = dm(form.command + ' ' + form.draft);
    const check = await c.handle(send);
    assert.match(check.text, /尚未提交/);
    assert.match(check.text, /继续执行第二步/);
    await assert.rejects(c.handle(send));
    const action = click(check, '发送给');
    await c.handle(action);
    await assert.rejects(c.handle(action));
    await until(() => f.agent.inputs.length === 1);
    await m.idle();
    assert.match(f.agent.inputs[0]!.text, /继续执行第二步/);
  },
);
run(
  'one-off notification does not follow later workbench turns and expired focus cannot fall through',
  async (f) => {
    const m = f.manager,
      c = m.continuity;
    await personal(f);
    const n = await m.createDashboardTask({ key: 'root', title: '订单接管' });
    const offer = await c.handle(work('takeover ' + phrase));
    await c.handle(click(offer, '继续对话'));
    await c.handle(work('once ' + n.sessionId + ' 运行一次'));
    await until(() => c.state().deliveries[0]?.state === 'sent');
    await m.idle();
    m.submit(n.sessionId!, '第二次');
    await until(() => f.agent.inputs.length === 2);
    await m.idle();
    assert.equal(c.state().deliveries.length, 1);
    await c.handle(work('focus ' + n.sessionId));
    const now = Date.now;
    try {
      Date.now = () => now() + 16 * 60_000;
      await m.receive(dm('这一条不能误投'));
    } finally {
      Date.now = now;
    }
    assert.equal(f.store.list().length, 1);
    assert.equal(f.agent.inputs.length, 2);
    assert.match(f.channel.sent.at(-1)!.text, /未发送/);
  },
);
run(
  'HTTP policy controls and request decisions require dashboard auth and confirmation of the actual applicant',
  async (f) => {
    const c = f.manager.continuity;
    const t = await f.manager.createDashboardTask({ key: 'old', title: '旧版任务' });
    const l = await personal(f);
    const offer = await c.handle(work('takeover 旧版任务'));
    await c.handle(click(offer, '申请接续'));
    const v = c.state().requests[0]!;
    const server = createDashboard(f.manager, 'secret');
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const base =
        'http://127.0.0.1:' + (server.address() as { port: number }).port + '/api/continuity';
      const api = (path: string, data?: unknown, auth = true) =>
        fetch(base + path, {
          method: data ? 'POST' : 'GET',
          headers: auth ? { Authorization: 'Bearer secret' } : {},
          body: data ? JSON.stringify(data) : undefined,
        });
      const link = '/links/' + l.id + '/policy',
        request = '/requests/' + v.id;
      assert.equal((await api(link, {}, false)).status, 401);
      assert.equal((await api(request, undefined, false)).status, 401);
      assert.equal((await (await api(request)).json())[0].sid, t.sessionId);
      const data = { sender: 'alice', conversation: 'chat-1', phrase: v.phrase, key: t.key };
      assert.equal((await api(request + '/decision', { ...data, sender: 'bob' })).status, 400);
      assert.equal((await api(request + '/decision', data)).status, 200);
      assert.equal(
        (await api(link, { workspace: null, version: l.personal!.version })).status,
        200,
      );
      assert.equal(c.state().entries.length, 1);
    } finally {
      await new Promise<void>((r) => server.close(() => r()));
    }
  },
);
test('chat intent parsing separates time, targets and explicit commands', () => {
  assert.equal(clues(phrase).terms, '订单');
  assert.equal(intent('看一下当前有哪些子任务需要我处理'), 'pending');
  assert.equal(clues('继续上午那个关于订单系统的规划').terms, '订单系统');
  assert.equal(intent('实现接管验证界面'), undefined);
});

run(
  'expiry, changed policy and stale single-click buttons fail without starting a session',
  async (f) => {
    const c = f.manager.continuity;
    const l = await personal(f);
    const t = await f.manager.createDashboardTask({ key: 'exp', title: '订单接管' });
    const offer = await c.handle(work('takeover ' + phrase));
    const waiting = await c.handle(click(await c.handle(work('takeover 另一个目标')), '申请接续'));
    const now = Date.now;
    try {
      Date.now = () => now() + 11 * 60000;
      await assert.rejects(c.handle(click(offer, '继续对话')));
      await assert.rejects(c.handle(click(waiting, '查看申请状态')));
    } finally {
      Date.now = now;
    }
    const fresh = await c.handle(work('takeover ' + phrase));
    const claimed = await c.handle(click(fresh, '继续对话'));
    click(claimed, '退出连续对话');
    const grant = c.state().entries[0]!;
    assert.equal(
      c.authorizedJob(t.sessionId!, { id: grant.id, version: grant.version, stage: 'other-stage' }),
      false,
    );
    c.policy(l.id, { workspace: null, version: l.personal!.version });
    await f.manager.receive(dm('不要误投到主聊天'));
    assert.match(f.channel.sent.at(-1)!.text, /未发送/);
    assert.equal(f.agent.inputs.length, 0);
    assert.equal(c.state().entries.length, 0);
    await assert.rejects(c.handle(click(fresh, '继续对话')));
  },
);

for (const platform of ['dingtalk', 'wechat', 'wecom'] as const)
  run(platform + ' uses scoped text commands when cards are unavailable', async (f) => {
    const m = f.manager,
      c = m.continuity,
      id = 'personal-' + platform;
    f.config.channels.push({
      ...f.config.channels[0],
      type: platform,
      id,
    } as (typeof f.config.channels)[number]);
    const replies: string[] = [];
    m.channels.set(id, {
      id,
      platform,
      async start() {},
      async stop() {},
      async send(_message, text) {
        replies.push(text);
      },
    });
    const send = (text: string) => {
      const message = dm(text);
      return m.receive({ ...message, route: { ...message.route, platform, account: id } });
    };
    const token = c.pair({ account: id });
    await send(token.command);
    const link = c.confirm(token.id, { sender: 'alice', conversation: 'chat-1' });
    c.policy(link.id, { workspace: 'default', version: null });
    const task = await m.createDashboardTask({ key: 'root', title: '订单接管' });
    await send(phrase);
    const command = replies.at(-1)!.match(/继续对话 (\/tab work take [a-f0-9]+)/)![1]!;
    await assert.rejects(c.handle(dm(command)));
    await send(command);
    assert.match(replies.at(-1)!, /当前对话 → 订单接管/);
    assert.match(replies.at(-1)!, /退出连续对话/);
    await send('继续落实原计划');
    await until(() => f.agent.inputs.length === 1);
    await m.idle();
    assert.equal(f.agent.inputs[0]!.session.id, task.sessionId);
    assert.equal(m.taskCatalog().length, 1);
  });

run('the picker navigates task hierarchy without granting or starting work', async (f) => {
  const m = f.manager,
    c = m.continuity;
  await personal(f);
  const root = await m.createDashboardTask({ key: 'main', title: 'A 型开发' });
  const child = await m.createDashboardTask({ key: 'leaf', title: '接口验证' }, root.key);
  await m.createDashboardTask({ key: 'another', title: 'B 型开发' });
  const preview = await c.handle(work('takeover 接管 A 型开发'));
  assert.doesNotMatch(preview.text, /B 型开发/);
  const stale = click(preview, '继续对话');
  const children = await c.handle(click(preview, '查看子任务'));
  assert.match(children.text, /接口验证/);
  assert.ok(!children.buttons.some((b) => b.label === '只看主任务'));
  await assert.rejects(c.handle(stale));
  const back = await c.handle(click(children, '返回上级'));
  assert.match(back.text, /A 型开发/);
  const other = await c.handle(click(back, '换一个'));
  assert.match(other.text, /B 型开发/);
  assert.equal(c.state().entries.length, 0);
  const node = await c.handle(click(await c.handle(work('takeover 接管 A 型开发')), '查看子任务'));
  const leaf = await c.handle(click(node, child.sessionId!.slice(0, 8)));
  await c.handle(click(leaf, '继续对话'));
  assert.deepEqual(
    c.state().entries.map((g) => g.anchor),
    [child.sessionId],
  );
  assert.equal(f.agent.inputs.length, 0);
});
