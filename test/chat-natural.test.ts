import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Incoming, ManagementView } from '../src/core/types.js';
import { fixture, incoming, until } from './helpers.js';

type Fixture = ReturnType<typeof fixture>;
const dm = (text: string): Incoming => ({ ...incoming(text, 'alice', ''), direct: true });

function directChat(f: Fixture) {
  const cards: ManagementView[] = [];
  Object.assign(f.channel, {
    async sendManagement(_message: Incoming, view: ManagementView) {
      cards.push(view);
    },
  });
  return async (text: string) => {
    const before = cards.length;
    await f.manager.receive(dm(text));
    assert.equal(cards.length, before + 1, 'Expected one reply card for ' + text);
    return cards[before]!;
  };
}

function run(
  name: string,
  check: (f: Fixture, send: ReturnType<typeof directChat>) => Promise<void>,
) {
  test(name, async () => {
    const f = fixture();
    try {
      await check(f, directChat(f));
    } finally {
      await f.cleanup();
    }
  });
}

async function personal(f: Fixture) {
  const c = f.manager.continuity;
  const pair = c.pair({ account: f.channel.id });
  await c.handle(dm(pair.command));
  const link = c.confirm(pair.id, { sender: 'alice', conversation: 'chat-1' });
  c.policy(link.id, { version: null, workspace: 'default' });
}

async function nextTurn(f: Fixture, sid: string) {
  const request = dm('列出剩余的三个里程碑');
  await f.manager.receive(request);
  await f.manager.receive(request);
  await until(() => f.agent.inputs.length > 0);
  await f.manager.idle();
  assert.deepEqual(
    f.agent.inputs.map((run) => run.session.id),
    [sid],
  );
  assert.ok(f.agent.inputs[0]!.text.includes(request.text));
}

run(
  'an exact Feishu request focuses one personal task without running the agent',
  async (f, send) => {
    await personal(f);
    const task = await f.manager.createDashboardTask({ key: 'a', title: 'A 型开发' });
    await f.manager.createDashboardTask({ key: 'b', title: 'B 型开发' });
    const reply = await send('接管 A 型开发');
    assert.match(reply.text, /当前对话 → A 型开发/);
    assert.equal(f.agent.inputs.length, 0);
    assert.equal(f.store.taskJobs().length, 0);
    assert.deepEqual(
      f.manager.continuity.state().entries.map((g) => g.anchor),
      [task.sessionId],
    );
    await nextTurn(f, task.sessionId!);
  },
);

run(
  'asking for my tasks when only one is visible does not claim it or retarget ongoing work',
  async (f, send) => {
    await personal(f);
    const task = await f.manager.createDashboardTask({ key: 'a', title: '支付系统开发' });
    await f.manager.createDashboardTask({
      key: 'hidden',
      title: '另一个内部项目',
      chatAccess: 'private',
    });
    const list = await send('我的任务');
    assert.match(list.text, /支付系统开发/);
    assert.doesNotMatch(JSON.stringify(list), /另一个内部项目/);
    assert.equal(f.manager.continuity.state().entries.length, 0);
    await send('继续支付系统开发');
    await f.manager.createDashboardTask({ key: 'b', title: '物流系统开发' });
    const updated = await send('我的任务');
    assert.match(updated.text, /物流系统开发/);
    assert.equal(f.agent.inputs.length, 0);
    await nextTurn(f, task.sessionId!);
  },
);

run(
  'a matching invitation still requires consent, then the same words resume just that task',
  async (f, send) => {
    const c = f.manager.continuity;
    const original = f.store.create(dm('').route, 'codex', f.dir);
    original.channelContext = { conversationType: 'direct' };
    f.store.save(original);
    const task = await f.manager.createDashboardTask({ key: 'a', title: 'A 型开发' });
    await f.manager.createDashboardTask({ key: 'hidden', title: '独立计划' });
    await f.manager.createDashboardTask({ key: 'child', title: '未授权下级' }, task.key);
    const { routes, targets } = c.invitationOptions();
    const target = targets.find((t) => t.sid === task.sessionId)!;
    c.invite({ route: routes[0]!.id, key: target.key, revision: target.revision });
    const preview = await send('接管 A 型开发');
    const confirm = preview.buttons.find((b) => b.label === '确认关联并继续');
    assert.ok(confirm);
    assert.equal(c.state().links.length, 0);
    assert.equal(c.state().entries.length, 0);
    await send(confirm.command);
    await send('退出连续对话');
    const list = await send('我的任务');
    assert.match(list.text, /A 型开发/);
    assert.doesNotMatch(JSON.stringify(list), /独立计划|未授权下级|当前对话 → A 型开发/);
    const reply = await send('接管 A 型开发');
    assert.match(reply.text, /当前对话 → A 型开发/);
    assert.equal(c.state().links[0]!.personal, undefined);
    assert.deepEqual(
      c.state().entries.map((g) => g.members),
      [[task.sessionId]],
    );
    assert.equal(f.agent.inputs.length, 0);
    await nextTurn(f, task.sessionId!);
    assert.equal(f.store.current(original.route)?.id, original.id);
  },
);

for (const method of ['button', 'ordinal'] as const) {
  run('a Feishu ' + method + ' resolves duplicate subtask titles in one step', async (f, send) => {
    await personal(f);
    const c = f.manager.continuity;
    const byParent = new Map<string, string>();
    for (const [index, title] of ['支付平台', '物流平台', '保密平台'].entries()) {
      const parent = await f.manager.createDashboardTask({
        key: 'parent-' + index,
        title,
        ...(title === '保密平台' ? { chatAccess: 'private' } : {}),
      });
      const child = await f.manager.createDashboardTask(
        { key: 'check-' + index, title: '接口验证' },
        parent.key,
      );
      byParent.set(title, child.sessionId!);
    }
    const choices = await send('接管 接口验证');
    assert.match(choices.text, /支付平台/);
    assert.match(choices.text, /物流平台/);
    assert.doesNotMatch(JSON.stringify(choices), /保密平台/);
    const items = choices.buttons.filter((b) => b.label.includes('接口验证'));
    assert.equal(items.length, 2);
    assert.equal(c.state().entries.length, 0);
    assert.equal(f.agent.inputs.length, 0);
    const order = ['支付平台', '物流平台'].sort(
      (a, b) => choices.text.indexOf(a) - choices.text.indexOf(b),
    );
    const sid = byParent.get(order[1]!)!;
    const reply = await send(method === 'button' ? items[1]!.command : '第二个');
    assert.match(reply.text, /当前对话 → .*接口验证/);
    // A delayed click from the previous card cannot redirect the next instruction.
    await f.manager.receive(dm(items[0]!.command));
    assert.deepEqual(
      c.state().entries.map((g) => g.anchor),
      [sid],
    );
    assert.equal(f.agent.inputs.length, 0);
    await nextTurn(f, sid);
  });
}

run('a combined Feishu request keeps the execution instruction unsent', async (f, send) => {
  await personal(f);
  await f.manager.createDashboardTask({ key: 'a', title: 'A 型开发' });
  const preview = await send('接管 A 型开发并继续执行第二步');
  assert.match(JSON.stringify(preview), /继续执行第二步/);
  assert.equal(f.agent.inputs.length, 0);
  assert.equal(f.store.taskJobs().length, 0);
});

run(
  'a named answer selects only the matching parent and a child can be resumed independently',
  async (f, send) => {
    await personal(f);
    const pay = await f.manager.createDashboardTask({ key: 'pay', title: '支付平台' });
    const cargo = await f.manager.createDashboardTask({ key: 'cargo', title: '物流平台' });
    const child = await f.manager.createDashboardTask(
      { key: 'pay-test', title: '接口验证' },
      pay.key,
    );
    await f.manager.createDashboardTask({ key: 'cargo-test', title: '接口验证' }, cargo.key);
    const preview = await send('接管接口验证');
    assert.match(preview.text, /支付平台 \/ 接口验证/);
    assert.equal(f.agent.inputs.length, 0);
    assert.match((await send('支付平台那个')).text, /当前对话 → .*接口验证/);
    assert.equal(f.manager.continuity.state().entries[0]!.anchor, child.sessionId);
    const parent = await send('接管支付平台');
    assert.ok(parent.buttons.some((b) => b.label === '查看子任务'));
    const sub = await send('查看子任务');
    assert.match(sub.text, /接口验证/);
    assert.doesNotMatch(sub.text, /物流平台/);
    assert.match((await send('第一项')).text, /当前对话 → .*接口验证/);
    await send('退出连续对话');
    assert.match((await send('继续上次的任务')).text, /当前对话 → .*接口验证/);
    await nextTurn(f, child.sessionId!);
  },
);

run(
  'page-scoped numbers cannot select stale pages, invalid rows or expired offers',
  async (f, send) => {
    await personal(f);
    for (let k = 1; k <= 4; k++)
      await f.manager.createDashboardTask({ key: 'dev-' + k, title: '开发项目' + k });
    const first = await send('工作台有哪些任务');
    assert.match(first.text, /1\/2/);
    const second = await send('下一页');
    assert.match(second.text, /2\/2/);
    assert.match((await send('第二个')).text, /本页/);
    await f.manager.receive(dm(first.buttons[0]!.command));
    assert.equal(f.manager.continuity.state().entries.length, 0);
    const now = Date.now;
    try {
      Date.now = () => now() + 301000;
      assert.match((await send('1')).text, /选择已结束/);
    } finally {
      Date.now = now;
    }
    assert.equal(f.manager.continuity.state().entries.length, 0);
    assert.equal(f.agent.inputs.length, 0);
    await send('工作台有哪些任务');
    const fresh = await send('下一页');
    const selected = fresh.text.match(/开发项目\d/)![0];
    const focused = await send('1');
    assert.ok(focused.text.includes('当前对话 → ' + selected));
    assert.match((await send('第一个')).text, /选择已结束/);
    assert.ok((await send('当前任务是什么')).text.includes(selected));
    assert.equal(f.agent.inputs.length, 0);
  },
);

run(
  'ambiguous wording, browse-only and pending branch access never silently expand access',
  async (f, send) => {
    const c = f.manager.continuity;
    const pair = c.pair({ account: f.channel.id });
    await c.handle(dm(pair.command));
    const link = c.confirm(pair.id, { sender: 'alice', conversation: 'chat-1' });
    const t = await f.manager.createDashboardTask({ key: 'root', title: '退款核验' });
    const preview = c.preview(t.key, {
      link: link.id,
      scope: 'branch',
      future: true,
      notify: false,
      rights: ['send', 'child'],
      discover: true,
    });
    c.grant(t.key, { token: preview.token });
    const view = await send('接管退款核验');
    assert.ok(view.buttons.some((b) => b.label === '继续对话'));
    assert.equal(c.state().entries[0]!.active, false);
    assert.doesNotMatch((await send('我的任务')).text, /当前对话/);
    assert.equal(c.state().entries[0]!.active, false);
    assert.equal(f.agent.inputs.length, 0);
  },
);

run(
  'a workbench reference excludes original bot sessions; linked chats can view and switch without another prompt',
  async (f, send) => {
    await personal(f);
    const s = f.store.create(dm('').route, 'codex', f.dir);
    s.channelContext = { conversationType: 'direct' };
    f.store.save(s);
    const t = await f.manager.createDashboardTask({ key: 'work', title: '订单接管' });
    const menu = await send('关联工作台');
    assert.match(menu.text, /已关联工作台/);
    assert.match(menu.text, /订单接管/);
    assert.doesNotMatch(menu.text, /原聊天/);
    assert.equal(f.manager.continuity.state().entries.length, 0);
    const ask = await send('帮我借款，在电脑上创建的订单任务');
    assert.doesNotMatch(ask.text, /当前对话/);
    assert.equal(f.manager.continuity.state().entries.length, 0);
    const selected = await send('帮我接管在电脑上创建的订单任务');
    assert.match(selected.text, /当前对话 → 订单接管/);
    assert.equal(f.manager.continuity.state().entries[0]!.anchor, t.sessionId);
    assert.equal(f.agent.inputs.length, 0);
  },
);
