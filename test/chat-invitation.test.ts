import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Incoming, ManagementButton, ManagementView } from '../src/core/types.js';
import { createDashboard } from '../src/web/server.js';
import { fixture, incoming, until } from './helpers.js';

type Fixture = ReturnType<typeof fixture>;
const dm = (text: string): Incoming => ({ ...incoming(text, 'alice', ''), direct: true });
const run = (name: string, check: (f: Fixture) => Promise<void>) =>
  test(name, async () => {
    const f = fixture();
    try {
      await check(f);
    } finally {
      await f.cleanup();
    }
  });

function existingDM(f: Fixture) {
  const session = f.store.create(dm('').route, 'codex', f.dir);
  session.channelContext = { conversationType: 'direct' };
  f.store.save(session);
  return session;
}

function action(view: { buttons: ManagementButton[] }, label: string) {
  const button = view.buttons.find((b) => b.label.startsWith(label));
  assert.ok(button, 'Missing action ' + label);
  return dm(button.command);
}

function noAccess(f: Fixture) {
  const state = f.manager.continuity.state();
  assert.equal(state.links.length, 0);
  assert.equal(state.entries.length, 0);
  assert.equal(state.deliveries.length, 0);
}

async function prepare(f: Fixture) {
  const c = f.manager.continuity;
  const chat = existingDM(f);
  const task = await f.manager.createDashboardTask({
    key: 'web',
    title: '订单接管',
    objective: '核对这份计划',
  });
  const { routes, targets } = c.invitationOptions();
  const route = routes.find((item) => item.route.conversation === chat.route.conversation)!;
  const target = targets.find((item) => item.sid === task.sessionId)!;
  assert.ok(route && target);
  return { c, chat, task, input: { route: route.id, key: target.key, revision: target.revision } };
}

run(
  'only existing Lark DMs and eligible web nodes can be invited, never by a fabricated target or route',
  async (f) => {
    const { c, task, input } = await prepare(f);
    const hidden = await f.manager.createDashboardTask({
      key: 'hidden',
      title: '保密计划',
      chatAccess: 'private',
    });
    await f.manager.createDashboardTask({ key: 'child', title: '保密下级' }, hidden.key);
    const base = dm('').route;
    for (const [conversation, sender, type] of [
      ['group', 'alice', 'group'],
      ['unknown', 'alice', undefined],
      ['no-access', 'outside', 'direct'],
    ] as const) {
      f.store.create(
        { ...base, conversation, sender },
        'codex',
        f.dir,
        undefined,
        type ? { conversationType: type } : undefined,
      );
    }
    const { routes, targets } = c.invitationOptions();
    assert.deepEqual(
      routes.map((r) => r.route),
      [base],
    );
    assert.deepEqual(
      targets.map((t) => t.sid),
      [task.sessionId],
    );
    await assert.rejects(async () => c.invite({ ...input, route: '0'.repeat(64) }));
    await assert.rejects(async () => c.invite({ ...input, key: hidden.key }));
    await assert.rejects(async () => c.invite({ ...input, revision: '0'.repeat(64) }));
    assert.equal(c.state().invitations.length, 0);
    const uninvited = await c.handle(dm('/tab work link'));
    assert.doesNotMatch(uninvited.text, /订单接管|核对这份计划|保密计划/);
    assert.ok(!uninvited.buttons.some((b) => b.label.startsWith('确认关联并继续')));
    noAccess(f);
    assert.equal(f.channel.sent.length, 0);
  },
);

run(
  'the existing DM can accept a silent invitation once and continue only the selected web task',
  async (f) => {
    const { c, chat, task } = await prepare(f);
    const m = f.manager;
    const other = await m.createDashboardTask({ key: 'other', title: '另一份旧计划' });
    const child = await m.createDashboardTask({ key: 'child', title: '未授权下级' }, task.key);
    m.submit(task.sessionId!, '开始整理计划');
    await until(() => f.agent.inputs.length === 1);
    await m.idle();
    const original = f.store.get(task.sessionId!)!;
    assert.ok(original.nativeId);
    const { routes, targets } = c.invitationOptions();
    const target = targets.find((t) => t.sid === task.sessionId)!;
    const input = { route: routes[0]!.id, key: target.key, revision: target.revision };
    const start = Date.now();
    const invitation = await c.invite(input);
    assert.ok(
      invitation.expires >= start + 86400000 && invitation.expires <= Date.now() + 86400000,
    );
    assert.equal((await c.invite(input)).id, invitation.id);
    const sibling = targets.find((t) => t.sid === other.sessionId)!;
    await assert.rejects(async () =>
      c.invite({ ...input, key: sibling.key, revision: sibling.revision }),
    );
    assert.equal(c.state().invitations.length, 1);
    assert.equal(f.channel.sent.length, 0);
    noAccess(f);

    const cards: ManagementView[] = [];
    Object.assign(f.channel, {
      async sendManagement(_msg: Incoming, view: ManagementView) {
        cards.push(view);
      },
    });
    for (const text of [
      '关联工作台',
      '接管订单接管',
      '/tab work link',
      '/tab work takeover 订单接管',
    ]) {
      const count = cards.length;
      await m.receive(dm(text));
      assert.equal(cards.length, count + 1);
      const card = cards.at(-1)!;
      action(card, '确认关联并继续');
      assert.doesNotMatch(card.text, /另一份旧计划|未授权下级/);
      noAccess(f);
    }
    assert.equal(f.agent.inputs.length, 1);
    const confirm = action(cards.at(-1)!, '确认关联并继续');
    await m.receive(confirm);
    assert.match(cards.at(-1)!.text, /当前对话/);
    action(cards.at(-1)!, '退出连续对话');
    const state = c.state();
    assert.equal(state.invitations.length, 0);
    assert.equal(state.links.length, 1);
    assert.deepEqual(state.links[0]!.route, chat.route);
    assert.equal(state.links[0]!.personal, undefined);
    assert.equal(state.entries.length, 1);
    const grant = state.entries[0]!;
    assert.equal(grant.anchor, task.sessionId);
    assert.equal(grant.scope, 'node');
    assert.deepEqual(grant.members, [task.sessionId]);
    assert.deepEqual(grant.rights, ['send']);
    assert.equal(grant.active, true);
    assert.equal(grant.future, false);
    assert.equal(grant.notify, false);
    await m.receive(dm(confirm.text)); // A second callback with a fresh platform event id.
    assert.deepEqual(c.state().entries, [grant]);
    assert.equal(c.state().links.length, 1);
    assert.equal(f.agent.inputs.length, 1);

    const later = await m.createDashboardTask({ key: 'later', title: '后续计划' });
    for (const excluded of [other, child, later]) {
      assert.equal(c.entries(excluded.key).entries.length, 0);
      await assert.rejects(c.handle(dm('/tab work send ' + excluded.sessionId + ' 继续')));
    }
    const next = dm('逐条检查第二步');
    await m.receive(next);
    await m.receive(next);
    await until(() => f.agent.inputs.length === 2);
    await m.idle();
    assert.equal(f.agent.inputs.length, 2);
    const turn = f.agent.inputs[1]!;
    assert.equal(turn.session.id, original.id);
    assert.equal(turn.session.nativeId, original.nativeId);
    assert.equal(turn.session.currentStageId, original.currentStageId);
    assert.deepEqual(turn.session.route, original.route);
    assert.equal(f.store.current(chat.route)?.id, chat.id);
    assert.equal(f.store.taskRecords().length, 4);
    assert.equal(c.state().deliveries.length, 0);
    assert.doesNotMatch(
      (await c.handle(dm('/tab work takeover'))).text,
      /另一份旧计划|未授权下级|后续计划/,
    );
  },
);

run(
  'a forwarded invitation cannot be claimed from another user, bot, chat, thread or group',
  async (f) => {
    const { c, input } = await prepare(f);
    await c.invite(input);
    const invite = await c.handle(dm('/tab work link'));
    const confirmation = action(invite, '确认关联并继续');
    const route = confirmation.route;
    const bot = f.config.channels[0]!;
    assert.equal(bot.type, 'lark');
    f.config.channels.push({ ...bot, id: 'other-lark', botOpenId: 'other-bot' });
    for (const message of [
      { ...confirmation, route: { ...route, sender: 'bob' } },
      { ...confirmation, route: { ...route, account: 'other-lark' } },
      { ...confirmation, route: { ...route, conversation: 'other-chat' } },
      { ...confirmation, route: { ...route, thread: 'topic' } },
      { ...confirmation, direct: false },
      { ...confirmation, groupMessage: { mentioned: true } },
      { ...confirmation, quoted: true },
    ]) {
      // A rejected command or a generic guidance card are both valid safe responses.
      for (const text of ['/tab work link', confirmation.text]) {
        const result = await c.handle({ ...message, text }).catch(() => undefined);
        if (result) {
          assert.doesNotMatch(result.text, /订单接管|核对这份计划/);
          assert.ok(!result.buttons.some((b) => b.label.startsWith('确认关联并继续')));
        }
      }
      noAccess(f);
    }
    await c.handle(confirmation);
    assert.equal(c.state().entries.length, 1);
    assert.equal(f.agent.inputs.length, 0);
  },
);

for (const change of ['revocation', 'expiration', 'bot replacement', 'edited objective'] as const) {
  run('a pending chat confirmation is invalid after ' + change, async (f) => {
    const { c, input, task } = await prepare(f);
    const invitation = await c.invite(input);
    const confirmation = action(await c.handle(dm('/tab work link')), '确认关联并继续');
    const now = Date.now;
    try {
      if (change === 'revocation') await c.revokeInvitation(invitation.id);
      if (change === 'expiration') Date.now = () => invitation.expires + 1;
      if (change === 'bot replacement') {
        const bot = f.config.channels[0]!;
        assert.equal(bot.type, 'lark');
        bot.botOpenId = 'different-bot';
      }
      if (change === 'edited objective') {
        const record = f.store.taskRecord(task.taskId!)!;
        record.objective = '变更后需要重新确认';
        f.store.saveTask(record);
        await assert.rejects(async () => c.invite(input));
      }
      await f.manager.receive(confirmation);
      const current = await c.handle(dm('/tab work link'));
      assert.ok(!current.buttons.some((b) => b.label.startsWith('确认关联并继续')));
      noAccess(f);
      assert.equal(f.agent.inputs.length, 0);
      assert.equal(f.store.taskJobs().length, 0);
    } finally {
      Date.now = now;
    }
  });
}

run(
  'dashboard invitation options, issuance and revocation each require authentication',
  async (f) => {
    const { input, c } = await prepare(f);
    const server = createDashboard(f.manager, 'invitation-test');
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const base =
        'http://127.0.0.1:' +
        (server.address() as { port: number }).port +
        '/api/continuity/invitations';
      const request = (suffix: string, data?: unknown, auth = true) =>
        fetch(base + suffix, {
          method: data ? 'POST' : 'GET',
          headers: {
            'Content-Type': 'application/json',
            ...(auth ? { Authorization: 'Bearer invitation-test' } : {}),
          },
          body: data ? JSON.stringify(data) : undefined,
        });
      assert.equal((await request('/options', undefined, false)).status, 401);
      assert.equal((await request('', input, false)).status, 401);
      assert.equal(c.state().invitations.length, 0);
      const options = await request('/options');
      assert.ok(options.ok);
      assert.deepEqual(await options.json(), c.invitationOptions());
      const create = await request('', input);
      assert.ok(create.ok);
      const { id } = (await create.json()) as { id: string };
      assert.equal(c.state().invitations[0]!.id, id);
      const revoke = '/' + id + '/revoke';
      assert.equal((await request(revoke, {}, false)).status, 401);
      assert.equal(c.state().invitations.length, 1);
      assert.ok((await request(revoke, {})).ok);
      assert.equal(c.state().invitations.length, 0);
      noAccess(f);
      assert.equal(f.channel.sent.length, 0);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  },
);

run(
  'an existing private chat cannot confirm by bare text and does not keep waiting after invitation redemption',
  async (f) => {
    const { c, input } = await prepare(f);
    const request = await c.handle(dm('/tab work takeover 电脑上的订单任务'));
    await c.handle(action(request, '申请关联'));
    assert.equal(c.state().requests.length, 1);
    c.invite(input);
    const view = await c.handle(dm('/tab work link'));
    for (const reply of ['1', '确认', '好的']) {
      await f.manager.receive(dm(reply));
      assert.match(f.channel.sent.at(-1)!.text, /请点卡片/);
    }
    noAccess(f);
    await c.handle(action(view, '确认关联并继续'));
    assert.equal(c.state().requests.length, 0);
    assert.match((await c.handle(dm('/tab work tracking'))).text, /此私聊已关联/);
    assert.equal(f.agent.inputs.length, 0);
  },
);
