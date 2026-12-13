import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fixture, incoming, until } from './helpers.js';
import { createDashboard } from '../src/web/server.js';
import type { Incoming, ManagementView } from '../src/core/types.js';

const im = (args = '', sender = 'alice'): Incoming => ({
  ...incoming('/tab work' + (args ? ' ' + args : ''), sender, ''),
  direct: true,
});
type Fixture = ReturnType<typeof fixture>;
async function pair(f: Fixture) {
  const c = f.manager.continuity;
  const challenge = c.pair({ account: f.channel.id });
  await f.manager.receive(im('pair ' + challenge.id));
  return c.confirm(challenge.id, { sender: 'alice', conversation: 'chat-1' });
}
const base = {
  scope: 'branch',
  future: true,
  rights: ['send', 'child', 'report', 'settings', 'approve', 'control'],
  discover: true,
  notify: false,
};
async function setup(f: Fixture, extra = {}) {
  const link = await pair(f),
    m = f.manager,
    c = m.continuity;
  const root = await m.createDashboardTask({ key: 'root', title: '订单上线' });
  const branch = await m.createDashboardTask({ key: 'B', title: '回归验证' }, root.key);
  const sibling = await m.createDashboardTask({ key: 'A', title: '未授权接口' }, root.key);
  const p = c.preview(branch.key, { ...base, link: link.id, ...extra });
  const grant = c.grant(branch.key, { token: p.token });
  return { link, root, branch, sibling, grant, c, m };
}
test('only verified direct senders can link. No implicit workbench access or identity by user name', async () => {
  const f = fixture();
  try {
    const c = f.manager.continuity,
      challenge = c.pair({ account: f.channel.id });
    const cmd = im('pair ' + challenge.id);
    await assert.rejects(
      c.handle({ ...cmd, direct: false, groupMessage: { mentioned: true } }),
      /指定机器人私聊/,
    );
    await c.handle(cmd);
    assert.throws(() => c.confirm(challenge.id, { sender: 'bob', conversation: 'chat-1' }));
    c.confirm(challenge.id, { sender: 'alice', conversation: 'chat-1' });
    assert.throws(() => c.confirm(challenge.id, { sender: 'alice', conversation: 'chat-1' }));
    const local = await f.manager.createDashboardTask({ key: 'web', title: '保密项目' });
    assert.doesNotMatch((await c.handle(im())).text, /保密项目/);
    await assert.rejects(c.handle(im('send ' + local.sessionId + ' 继续')));
    assert.equal(f.store.taskJobs().length, 0);
  } finally {
    await f.cleanup();
  }
});
test('claim, split in IM, return to the same web session and revoke with stale cards', async () => {
  const f = fixture();
  try {
    const { branch, grant, c, m } = await setup(f);
    const sid = branch.sessionId!;
    const directory = await c.handle(im());
    assert.match(directory.text, /回归验证/);
    assert.doesNotMatch(directory.text, /未授权|订单上线/);
    await assert.rejects(c.handle(im('send ' + sid + ' 审核')));
    const open = await c.handle(im('open ' + sid));
    const confirm = { ...im(), text: open.buttons[0]!.command };
    await assert.rejects(c.handle({ ...im('', 'bob'), text: confirm.text }));
    await c.handle(confirm);
    await assert.rejects(c.handle(confirm));
    assert.equal(f.agent.inputs.length, 0);
    const preview = await c.handle(im('child ' + sid + ' 重复扣款 | 验证重放 | claude'));
    const create = { ...im(), text: preview.buttons[0]!.command };
    await c.handle(create);
    await assert.rejects(c.handle(create));
    const leaf = f.store.taskRecords().find((t) => t.parentId === branch.taskId)!;
    assert.equal(leaf.agent, 'claude');
    assert.equal(leaf.route.platform, 'local');
    assert.equal(leaf.deferred, true);
    assert.match((await c.handle(im('open ' + sid))).text, /重复扣款/);
    await m.receive(im('send ' + leaf.sessionId + ' 验证超时'));
    await until(() => f.agent.inputs.length === 1);
    await m.idle();
    m.submit(leaf.sessionId!, '补充并发');
    await until(() => f.agent.inputs.length === 2);
    await m.idle();
    assert.equal(f.agent.inputs[1]!.session.id, leaf.sessionId);
    assert.equal(f.agent.inputs[1]!.session.nativeId, 'native-1');
    const old = await c.handle(im('control ' + leaf.sessionId));
    c.revoke(grant.id, { version: 2, exclude: leaf.sessionId });
    await assert.rejects(c.handle({ ...im(), text: old.buttons[2]!.command }));
    assert.doesNotMatch((await c.handle(im('open ' + sid))).text, /重复扣款/);
    await assert.rejects(c.handle(im('open ' + leaf.sessionId)));
    assert.equal(f.store.taskRecords().length, 4);
  } finally {
    await f.cleanup();
  }
});
test('a new child invalidates an entry preview, and snapshot permissions do not spread', async () => {
  const f = fixture();
  try {
    const { c, link, root, grant, m } = await setup(f);
    c.revoke(grant.id, { version: 1 });
    const input = { ...base, link: link.id, discover: false, future: false };
    const p = c.preview(root.key, input);
    await m.createDashboardTask({ key: 'more', title: '新增分支' }, root.key);
    assert.throws(() => c.grant(root.key, { token: p.token }), /重新预览/);
    c.grant(root.key, { token: c.preview(root.key, input).token });
    await m.createDashboardTask({ key: 'later', title: '后续节点' }, root.key);
    const view = await c.handle(im('open ' + root.sessionId));
    assert.match(view.text, /新增分支/);
    assert.doesNotMatch(view.text, /后续节点/);
    await assert.rejects(c.handle(im('child ' + root.sessionId + ' 额外工作')));
    c.unlink(link.id);
    await assert.rejects(c.handle(im('open ' + root.sessionId)));
  } finally {
    await f.cleanup();
  }
});
test('withdrawal cancels queued chat messages without stopping an active web turn', async () => {
  const f = fixture(),
    gate = Promise.withResolvers<void>();
  try {
    const { branch, grant, c, m } = await setup(f, { discover: false });
    f.agent.handler = async (run) => {
      run.hooks.nativeId('active');
      await gate.promise;
    };
    m.submit(branch.sessionId!, '工作台');
    await until(() => f.agent.inputs.length === 1);
    await c.handle(im('send ' + branch.sessionId + ' 私聊'));
    c.revoke(grant.id, { version: 1 });
    gate.resolve();
    await m.idle();
    await until(() => f.store.taskJobs().some((j) => j.state === 'cancelled' && j.text === '私聊'));
    assert.equal(f.agent.inputs.length, 1);
    assert.equal(f.store.get(branch.sessionId!)!.nativeId, 'active');
  } finally {
    gate.resolve();
    await f.cleanup();
  }
});
test('secondary inbox approvals use the same live request once. Unapproved actors never see the node', async () => {
  const f = fixture();
  try {
    const { branch, c, m } = await setup(f, { discover: false, notify: true });
    let decisions = 0;
    f.agent.handler = async (run) => {
      const answer = await run.hooks.ask(
        { kind: 'approval', title: '开发确认', detail: '验证' },
        run.signal,
      );
      if ('allow' in answer && answer.allow) decisions++;
    };
    m.submit(branch.sessionId!, '审批用例');
    await until(() => m.interactions().length === 1);
    const pending = m.interactions()[0]!;
    const view = await c.handle(im('requests ' + branch.sessionId));
    const accept = view.buttons.find((b) => b.label === '允许一次')!.command;
    await assert.rejects(c.handle({ ...im('', 'bob'), text: accept }));
    await c.handle({ ...im(), text: accept });
    assert.throws(() => m.answer(branch.sessionId!, pending.id, { allow: true }));
    await m.idle();
    assert.equal(decisions, 1);
    await until(() => c.state().deliveries.some((d) => d.state === 'sent'));
    assert.ok(f.channel.sent.every((r) => r.message.route.sender === 'alice' && r.message.direct));
  } finally {
    await f.cleanup();
  }
});
test('authenticated continuity API keeps pairing private and deduplicates web messages', async () => {
  const f = fixture(),
    server = createDashboard(f.manager, 'test');
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  try {
    const url = 'http://127.0.0.1:' + (server.address() as { port: number }).port + '/api';
    const post = (path: string, body: unknown) =>
      fetch(url + path, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test' },
        body: JSON.stringify(body),
      });
    assert.equal((await fetch(url + '/continuity')).status, 401);
    const key = randomUUID();
    const link = await pair(f);
    const root = (await (
      await post('/task-nodes', { key: 'root', title: '待查找', discoverLink: link.id })
    ).json()) as { sessionId: string };
    assert.match((await f.manager.continuity.handle(im())).text, /待查找/);
    const entryUrl = url + '/task-nodes/session:' + root.sessionId + '/entries';
    assert.equal((await fetch(entryUrl)).status, 401);
    const view = (await (
      await fetch(entryUrl, { headers: { Authorization: 'Bearer test' } })
    ).json()) as { entries: Record<string, unknown>[] };
    assert.equal(view.entries[0]?.input, 'discover');
    assert.equal('origin' in view.entries[0]!, false);
    assert.deepEqual(view.entries[0]?.locations, []);
    const path = '/sessions/' + root.sessionId + '/messages';
    for (let i = 0; i < 2; i++)
      assert.equal((await post(path, { text: '同一个请求', key })).status, 200);
    assert.equal((await post(path, { text: '更换内容', key })).status, 400);
    await until(() => f.agent.inputs.length === 1);
    assert.equal(f.store.taskJobs().length, 1);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
    await f.cleanup();
  }
});
test('Lark form is bound to the server selected node and confirms a child exactly once', async () => {
  const { ManagementCards, larkManagementCard, larkManagementAction } =
    await import('../src/channels/management-cards.js');
  const f = fixture(),
    cards = new ManagementCards(),
    views: ManagementView[] = [];
  Object.assign(f.channel, {
    onManagementAction(fn: typeof cards.handler) {
      cards.handler = fn;
    },
    async sendManagement(_m: Incoming, v: ManagementView) {
      views.push(v);
    },
  });
  f.manager.registerChannel(f.channel);
  try {
    const { branch, m } = await setup(f, { discover: false });
    const msg = im('child ' + branch.sessionId);
    await m.receive(msg);
    const view = views.at(-1)!;
    const entry = cards.open(msg, view);
    entry.messageId = 'om_test';
    const rendered = larkManagementCard(entry, view.text, true);
    assert.match(JSON.stringify(rendered), /work_input/);
    const click = {
      operator: { open_id: 'alice' },
      context: { open_chat_id: 'chat-1', open_message_id: 'om_test' },
      action: {
        name: 'management:' + entry.id + ':work-save',
        form_value: { work_input: '私聊创建子任务 | 通过回归' },
      },
    };
    assert.equal(larkManagementAction(cards, { ...click, operator: { open_id: 'bob' } }).ok, false);
    const result = larkManagementAction(cards, click);
    assert.ok(result.ok);
    await result.run?.();
    assert.equal(larkManagementAction(cards, click).ok, false);
    assert.match(views.at(-1)!.text, /私聊创建子任务/);
    const cmd = views.at(-1)!.buttons[0]!.command;
    await m.receive({ ...im(), text: cmd });
    await m.receive({ ...im(), text: cmd });
    assert.equal(
      f.store
        .taskRecords()
        .filter((t) => t.title === '私聊创建子任务' && t.parentId === branch.taskId).length,
      1,
    );
  } finally {
    await f.cleanup();
  }
});
test('a second paired channel opens the same local session while the other remains active', async () => {
  const f = fixture();
  try {
    const { c, m, branch, grant } = await setup(f, { discover: false });
    const wechat = {
      ...im(),
      route: {
        ...im().route,
        platform: 'wechat' as const,
        account: 'test-wechat',
        conversation: 'dm',
      },
    };
    f.config.channels.push({
      ...f.config.channels[0]!,
      type: 'wechat',
      id: 'test-wechat',
    } as (typeof f.config.channels)[number]);
    const challenge = c.pair({ account: wechat.route.account });
    await c.handle({ ...wechat, text: challenge.command });
    const link = c.confirm(challenge.id, { sender: 'alice', conversation: 'dm' });
    const p = c.preview(branch.key, { ...base, link: link.id, discover: false });
    c.grant(branch.key, { token: p.token });
    const msg = { ...wechat, text: '/tab work send ' + branch.sessionId + ' 从微信补充' };
    await c.handle(msg);
    await until(() => f.agent.inputs.length === 1);
    await m.idle();
    c.revoke(grant.id, { version: 1 });
    await assert.rejects(c.handle(im('open ' + branch.sessionId)));
    assert.match(
      (await c.handle({ ...wechat, text: '/tab work open ' + branch.sessionId })).text,
      /回归验证/,
    );
    assert.equal(f.store.get(branch.sessionId!)!.route.platform, 'local');
    assert.equal(f.store.taskRecords().length, 3);
  } finally {
    await f.cleanup();
  }
});
test('claim a single subbranch, handle its unpublished report and activate its deferred parent', async () => {
  const f = fixture();
  try {
    const { m, c, branch } = await setup(f);
    const leaf = await m.createDashboardTask({ key: 'test', title: '扣款验证' }, branch.key);
    const click = async (cmd: string) => c.handle({ ...im(), text: cmd });
    const preview = await c.handle(im('open ' + branch.sessionId));
    const leafView = await click(
      preview.buttons.find((b) => b.label.includes('扣款验证'))!.command,
    );
    await click(leafView.buttons[0]!.command);
    await assert.rejects(c.handle(im('send ' + branch.sessionId + ' 继续')));
    await c.handle(im('send ' + leaf.sessionId + ' 准备回归'));
    await until(() => f.agent.inputs.length === 1);
    await m.idle();
    await click((await c.handle(im('open ' + branch.sessionId))).buttons[0]!.command);
    m.tasks.report(leaf.sessionId!, {
      summary: '回归合格',
      checks: ['通过'],
      issues: [],
      artifacts: [],
    });
    const ready = await c.handle(im('open ' + leaf.sessionId));
    await click(ready.buttons.find((b) => b.label.includes('交给上级'))!.command);
    const waiting = await c.handle(im('open ' + leaf.sessionId));
    assert.match(waiting.text, /等待启动父任务/);
    await click(waiting.buttons.find((b) => b.label.includes('启动上级'))!.command);
    await until(() =>
      f.agent.inputs.some(
        (r) => r.session.id === branch.sessionId && r.text.startsWith('【tab-ai 子任务结果'),
      ),
    );
    assert.equal(f.store.taskRecord(leaf.taskId!)?.state, 'review');
  } finally {
    await f.cleanup();
  }
});
test('settings confirm is per node and rejects a stale workbench revision', async () => {
  const f = fixture();
  try {
    Object.assign(f.agent, {
      async models() {
        return [
          { id: 'fast', label: '快速', efforts: [] },
          { id: 'large', label: '完整', efforts: [{ id: 'high', label: '高' }] },
        ];
      },
    });
    const { m, c, branch, sibling } = await setup(f, { discover: false });
    const sid = branch.sessionId!;
    await c.handle(im('models ' + sid));
    const stale = await c.handle(im('model ' + sid + ' large high'));
    m.settings.save(sid, { model: 'fast' }, 0);
    await assert.rejects(c.handle({ ...im(), text: stale.buttons[0]!.command }), /已更新/);
    const next = await c.handle(im('model ' + sid + ' large high'));
    await c.handle({ ...im(), text: next.buttons[0]!.command });
    assert.equal(f.store.get(sid)?.settings?.effort, 'high');
    assert.equal(f.store.get(sibling.sessionId!)?.settings, undefined);
  } finally {
    await f.cleanup();
  }
});
