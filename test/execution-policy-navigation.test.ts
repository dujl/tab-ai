import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { CardRegistry } from '../src/channels/cards.js';
import { larkCard, larkCardAction } from '../src/channels/lark-cards.js';
import { fixture, incoming, until } from './helpers.js';
import type { Interaction, InteractionNavigation, ManagementView } from '../src/core/types.js';
import type { ExecutionCapabilities } from '../src/core/execution-policy.js';

const caps: ExecutionCapabilities = {
  presets: ['inherit', 'ask', 'risk', 'quiet'],
  boundaries: ['inherit', 'workspace', 'unrestricted'],
  source: 'fixture',
  detail: 'verified capabilities',
};

test('approval policy navigation is owner/source bound, does not decide or patch the approval, and expires with it', async () => {
  const registry = new CardRegistry();
  let answers = 0,
    opens = 0;
  const request: Interaction = {
    id: randomUUID(),
    sessionId: randomUUID(),
    kind: 'approval',
    title: '工具请求',
    detail: 'test command',
    createdAt: Date.now(),
    expiresAt: Date.now() + 10000,
  };
  const batch = registry.open(incoming(''), request, () => answers++, {
    async openExecutionPolicy(sender) {
      assert.equal(sender, 'alice');
      opens++;
    },
  });
  const prompt = batch.cards[0]!;
  prompt.messageId = 'original';
  assert.match(JSON.stringify(larkCard(prompt)), /调整会话策略/);
  const callback = (sender = 'alice', conversation = 'chat-1', messageId = 'original') => ({
    operator: { open_id: sender },
    context: { open_chat_id: conversation, open_message_id: messageId },
    action: { value: { id: prompt.id, action: 'execution-policy' } },
  });
  for (const raw of [
    callback('bob'),
    callback('alice', 'other'),
    callback('alice', 'chat-1', 'forwarded'),
  ]) {
    const result = larkCardAction(registry, raw);
    assert.equal(result.toast.type, 'error');
    assert.equal(result.navigation, undefined);
  }
  const result = larkCardAction(registry, callback());
  assert.equal(result.toast.type, 'success');
  assert.equal(result.card, undefined); // no stale approval-card replacement
  assert.equal(answers, 0);
  assert.equal(opens, 0); // transport can acknowledge before capability discovery
  await result.navigation!.run();
  assert.equal(opens, 1);
  assert.equal(prompt.status, undefined);
  assert.equal(answers, 0);
  request.expiresAt = Date.now() - 1;
  assert.equal(larkCardAction(registry, callback()).navigation, undefined);
  batch.close('ended');
  await result.navigation!.run();
  assert.equal(opens, 1);
  assert.equal(larkCardAction(registry, callback()).navigation, undefined);
  for (const kind of ['approval', 'question'] as const) {
    const other = registry.open(
      incoming(''),
      {
        ...request,
        kind,
        expiresAt: Date.now() + 10000,
        questions: [{ id: 'q', question: 'Question?' }],
      },
      () => answers++,
    );
    assert.equal(
      registry.submit(
        other.cards[0]!.id,
        { sender: 'alice', conversation: 'chat-1' },
        { action: 'execution-policy' },
      ).ok,
      false,
    );
  }
});

test('execution menu discovers capabilities on first entry, preserves saved settings on discovery failure and refreshes explicitly', async () => {
  const f = fixture(),
    views: ManagementView[] = [];
  let probes = 0,
    fail = false;
  Object.assign(f.channel, {
    async sendManagement(_m: unknown, view: ManagementView) {
      views.push(view);
    },
  });
  Object.assign(f.agent, {
    async executionCapabilities() {
      probes++;
      if (fail) throw Error('private native error');
      return caps;
    },
  });
  f.manager.registerChannel(f.channel);
  try {
    const s = f.store.create(incoming('').route, 'codex', f.dir);
    s.executionPolicy = { version: 1, preset: 'quiet', boundary: 'workspace' };
    f.store.save(s);
    const before = f.store.get(s.id);
    await f.manager.receive(incoming('/tab approval execution-menu'));
    assert.equal(probes, 1);
    assert.ok(
      views.at(-1)!.buttons.some((b) => b.command === '/tab approval execution-menu quiet'),
    );
    assert.match(views.at(-1)!.text, /免审批执行/);
    await f.manager.receive(incoming('/tab approval execution-menu quiet'));
    assert.equal(probes, 1);
    assert.ok(
      views.at(-1)!.buttons.some((b) => b.command === '/tab approval execution quiet workspace'),
    );
    fail = true;
    await f.manager.receive(incoming('/tab approval execution-options'));
    assert.equal(probes, 2);
    assert.match(views.at(-1)!.text, /读取 Agent 能力失败，原设置未改变/);
    assert.ok(!views.at(-1)!.text.includes('private native error'));
    assert.ok(!views.at(-1)!.buttons.some((b) => b.mutation));
    assert.deepEqual(f.store.get(s.id), before);
    assert.equal(f.agent.inputs.length, 0);
  } finally {
    await f.cleanup();
  }
});

test('live approval shortcut opens only its captured session without approving; duplicate and stale async navigation cannot target a successor binding', async () => {
  const f = fixture(),
    views: ManagementView[] = [];
  f.config.interactionTimeoutMs = 10000;
  let navigation: InteractionNavigation | undefined,
    probes = 0;
  let resolveProbe!: (value: ExecutionCapabilities) => void;
  Object.assign(f.channel, {
    async sendInteraction(
      _m: unknown,
      _r: Interaction,
      _answer: unknown,
      nav: InteractionNavigation,
    ) {
      navigation = nav;
      return { async close() {} };
    },
    async sendManagement(_m: unknown, view: ManagementView) {
      views.push(view);
    },
  });
  Object.assign(f.agent, {
    async executionCapabilities() {
      probes++;
      return new Promise<ExecutionCapabilities>((resolve) => {
        resolveProbe = resolve;
      });
    },
  });
  f.manager.registerChannel(f.channel);
  f.agent.handler = async (run) => {
    await run.hooks.ask(
      { kind: 'approval', title: '批准？', detail: 'unknown test command' },
      run.signal,
    );
  };
  try {
    await f.manager.receive(incoming('start'));
    await until(() => !!navigation);
    const pending = f.manager.interactions()[0]!,
      before = f.store.get(pending.sessionId)!;
    await navigation!.openExecutionPolicy('bob');
    assert.equal(probes, 0);
    const opening = navigation!.openExecutionPolicy('alice');
    await until(() => probes === 1);
    await navigation!.openExecutionPolicy('alice');
    assert.equal(probes, 1);
    resolveProbe(caps);
    await opening;
    assert.equal(views.at(-1)!.session!.id, pending.sessionId);
    assert.match(views.at(-1)!.text, /打开设置不会批准当前请求/);
    assert.equal(f.manager.interactions()[0]!.id, pending.id);
    assert.deepEqual(f.store.get(pending.sessionId), before);
    assert.equal(f.agent.inputs.length, 1);
    await f.manager.receive(incoming('/tab approval execution-menu quiet'));
    const choices = views.at(-1)!.buttons.filter((b) => b.mutation);
    assert.ok(choices.length > 0);
    assert.ok(choices.every((b) => !b.disabledReason));
    assert.match(views.at(-1)!.text, /将排队/);
    assert.equal(f.manager.interactions()[0]!.id, pending.id);
    f.manager.stop(pending.sessionId);
    await f.manager.idle();
    const count = views.length;
    await navigation!.openExecutionPolicy('alice');
    assert.equal(views.length, count);

    // A fresh approval whose workspace changes while discovery is pending must
    // not deliver a card into the successor binding.
    const s = f.store.get(pending.sessionId)!;
    s.workspace += '/changed';
    f.store.save(s);
    navigation = undefined;
    await f.manager.receive(incoming('again'));
    await until(() => !!navigation);
    const stale = navigation!.openExecutionPolicy('alice');
    await until(() => probes === 2);
    const current = f.store.get(pending.sessionId)!;
    current.workspace += '/successor';
    f.store.save(current);
    const prior = views.length;
    resolveProbe(caps);
    await stale;
    assert.equal(views.length, prior);
    assert.equal(f.manager.interactions().length, 1);
  } finally {
    resolveProbe?.(caps);
    await f.cleanup();
  }
});
