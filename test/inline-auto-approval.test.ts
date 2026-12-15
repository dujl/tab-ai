import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { chmodSync, copyFileSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, incoming, until } from './helpers.js';
import { approvalChoices } from '../src/core/approval-decisions.js';
import { nativeApprovalPolicy, nativeApprovalReviewer } from '../src/core/approval-policy.js';
import { executionRecords } from '../src/core/execution-records.js';
import { CardRegistry } from '../src/channels/cards.js';
import { larkCard, larkCardAction } from '../src/channels/lark-cards.js';
import { wecomCard } from '../src/channels/wecom-cards.js';
import { CodexAdapter } from '../src/agents/codex.js';
import type { Interaction, Answer } from '../src/core/types.js';

const request = (cwd = process.cwd()) => ({
  kind: 'approval' as const,
  approvalAutomation: 'codex-command-file' as const,
  title: 'Command',
  detail: '/bin/pwd',
  approvalEvidence: {
    agent: 'codex' as const,
    nativeRequestId: randomUUID(),
    kind: 'command' as const,
    command: '/bin/pwd',
    cwd,
  },
  approvalOptions: approvalChoices(false, true).filter((o) => o.id !== 'deny'),
});

test('a run grant applies only to later requests, never to already pending items, questions or another session', async () => {
  const f = fixture(),
    answers: Answer[] = [];
  f.agent.handler = async (run) => {
    if (run.text === 'other') {
      answers.push(await run.hooks.ask(request(run.session.workspace), run.signal));
      return;
    }
    const first = run.hooks.ask(request(run.session.workspace), run.signal),
      second = run.hooks.ask(request(run.session.workspace), run.signal);
    answers.push(...(await Promise.all([first, second])));
    answers.push(await run.hooks.ask(request(run.session.workspace), run.signal));
    answers.push(
      await run.hooks.ask(
        {
          kind: 'question',
          title: 'Which input?',
          detail: '',
          questions: [{ id: 'q', question: 'Choose', options: ['one'] }],
        },
        run.signal,
      ),
    );
  };
  // The question must stay pending while another session starts and its approval is audited.
  f.config.turnTimeoutMs = 15_000;
  f.config.interactionTimeoutMs = 10_000;
  try {
    const original = incoming('main');
    await f.manager.receive(original);
    await until(() => f.manager.interactions().length === 2, 5_000);
    const first = f.manager.interactions()[0]!;
    assert.deepEqual(
      first.approvalOptions?.map((o) => o.id),
      ['allow', 'cancel', 'class'],
    );
    assert.ok(first.approvalOffer);
    assert.throws(
      () => f.manager.answer('foreign-session', first.id, { allow: true, scope: 'auto' }),
      /不属于/,
    );
    assert.throws(
      () => f.manager.answer(first.sessionId, first.id, { allow: true, scope: 'auto' }),
      /不支持/,
    );
    f.manager.answer(first.sessionId, first.id, {
      allow: true,
      scope: 'class',
      offerId: first.approvalOffer!.id,
    });
    assert.equal(f.manager.interactions().length, 1);
    const second = f.manager.interactions()[0]!;
    f.manager.answer(second.sessionId, second.id, { allow: true });
    await until(
      () => answers.length === 3 && f.manager.interactions().some((r) => r.kind === 'question'),
      5_000,
    );
    assert.deepEqual(answers, [{ allow: true }, { allow: true }, { allow: true }]);
    assert.equal(f.store.get(first.sessionId)?.approvalControl?.mode, undefined);
    const question = f.manager.interactions().find((r) => r.kind === 'question')!;
    assert.equal(question.approvalOptions, undefined);
    await f.manager.receive(incoming('other', 'alice', 'other-topic'));
    await until(() => f.manager.interactions().length === 2, 5_000);
    const other = f.manager.interactions().find((r) => r.kind === 'approval')!;
    assert.notEqual(other.sessionId, first.sessionId);
    assert.notEqual(f.store.get(other.sessionId)?.approvalPolicy, 'auto-allow');
    const records = executionRecords(
      f.store,
      first.sessionId,
      { kind: 'approvals', limit: 20, q: '' },
      f.manager.interactions(),
    );
    const approved = records.items.filter((r: any) => r.status === 'allowed');
    assert.equal(approved.length, 3);
    assert.equal(approved.filter((r: any) => r.automatic).length, 1);
    assert.equal(approved.filter((r: any) => r.answer.scope === 'class').length, 1);
    f.manager.answer(other.sessionId, other.id, { allow: true });
    f.manager.answer(question.sessionId, question.id, { answers: { q: ['one'] } });
    await f.manager.idle();
  } finally {
    await f.cleanup();
  }
});

test('run grants can be revoked while a turn is running, then the next request asks again', async () => {
  const f = fixture();
  let resume!: () => void;
  f.agent.handler = async (run) => {
    await run.hooks.ask(request(run.session.workspace), run.signal);
    await new Promise<void>((r) => (resume = r));
    await run.hooks.ask(request(run.session.workspace), run.signal);
  };
  try {
    await f.manager.receive(incoming('work'));
    await until(() => f.manager.interactions().length === 1);
    const first = f.manager.interactions()[0]!;
    assert.throws(
      () => f.manager.answer(first.sessionId, first.id, { allow: true, scope: 'auto' }),
      /不支持/,
    );
    f.manager.answer(first.sessionId, first.id, {
      allow: true,
      scope: 'class',
      offerId: first.approvalOffer!.id,
    });
    await until(() => !!resume);
    const policy = f.manager.approvalPolicyInfo(first.sessionId);
    f.manager.controlApprovals(
      first.sessionId,
      policy.revision,
      policy.automation.epoch,
      'revoke',
      policy.grants[0]!.id,
    );
    resume();
    await until(() => f.manager.interactions().length === 1);
    const next = f.manager.interactions()[0]!;
    assert.equal(f.store.get(first.sessionId)?.approvalPolicy, undefined);
    f.manager.answer(next.sessionId, next.id, { allow: true });
    await f.manager.idle();
  } finally {
    resume?.();
    await f.cleanup();
  }
});

test('auto scope cannot be forged on an unsupported or expired request; close clears the policy', async () => {
  const f = fixture();
  f.agent.handler = async (run) => {
    await run.hooks.ask(
      { kind: 'approval', title: 'Unsupported', detail: '', approvalOptions: approvalChoices() },
      run.signal,
    );
  };
  try {
    await f.manager.receive(incoming('work'));
    await until(() => f.manager.interactions().length === 1);
    const r = f.manager.interactions()[0]!;
    assert.throws(
      () => f.manager.answer(r.sessionId, r.id, { allow: true, scope: 'auto' }),
      /不支持/,
    );
    assert.equal(f.store.get(r.sessionId)?.approvalPolicy, undefined);
    const internal = (f.manager as any).pending.get(r.id).request;
    const expires = internal.expiresAt;
    internal.expiresAt = Date.now() - 1;
    assert.throws(
      () => f.manager.answer(r.sessionId, r.id, { allow: true, scope: 'auto' }),
      /过期/,
    );
    internal.expiresAt = expires;
    f.manager.answer(r.sessionId, r.id, { allow: true });
    await f.manager.idle();
    await f.manager.setApprovalPolicy(
      r.sessionId,
      'on-request',
      f.manager.approvalPolicyInfo(r.sessionId).revision,
      false,
      'risk-based',
    );
    assert.equal(nativeApprovalPolicy(f.store.get(r.sessionId)!), 'on-request');
    assert.equal(nativeApprovalReviewer(f.store.get(r.sessionId)!), 'user');
    f.manager.closeSession(r.sessionId);
    assert.equal(f.store.get(r.sessionId)?.approvalPolicy, 'on-request');
  } finally {
    await f.cleanup();
  }
});

test('Feishu and WeCom bind a run grant to its offer; foreign/stale callbacks cannot enable it and Feishu rows stay bounded', () => {
  const registry = new CardRegistry(),
    answers: Answer[] = [];
  const r: Interaction = {
    ...request(),
    id: randomUUID(),
    sessionId: randomUUID(),
    createdAt: Date.now(),
    approvalOffer: { id: 'offer', epoch: 0 },
    approvalOptions: [
      ...approvalChoices(false, true),
      { id: 'class', label: '本轮允许此类', description: '仅当前目录' },
    ],
  };
  const p = registry.open(incoming(''), r, (_sender, answer) => answers.push(answer)).cards[0]!;
  p.messageId = 'om_card';
  const card = larkCard(p);
  assert.ok(
    card.elements.filter((e: any) => e.tag === 'action').every((e: any) => e.actions.length <= 3),
  );
  assert.match(JSON.stringify(card), /本轮允许此类/);
  assert.match(JSON.stringify(wecomCard(p)), /本轮允许此类/);
  const raw = {
    operator: { open_id: 'alice' },
    context: { open_chat_id: 'chat-1', open_message_id: 'om_card' },
    action: { value: { id: p.id, action: 'class' } },
  };
  assert.equal(
    larkCardAction(registry, { ...raw, operator: { open_id: 'stranger' } }).toast.type,
    'error',
  );
  assert.equal(larkCardAction(registry, raw).toast.type, 'success');
  assert.deepEqual(answers, [{ allow: true, scope: 'class', offerId: 'offer' }]);
  assert.equal(larkCardAction(registry, raw).toast.type, 'error');
  assert.equal(larkCard(p).header.template, 'green');
});

test('a native Codex approval carries the server-issued automation capability and receives only native accept', async () => {
  const f = fixture(),
    command = join(f.dir, 'codex-scopes.mjs');
  // This integration case starts a fresh executable and connects its MCP bridge.
  // Keep startup/answer timing separate from the short in-memory fixture defaults.
  f.config.turnTimeoutMs = 15000;
  f.config.turnIdleTimeoutMs = 15000;
  f.config.interactionTimeoutMs = 10000;
  copyFileSync(new URL('./fixtures/fake-codex-scopes.mjs', import.meta.url), command);
  chmodSync(command, 0o755);
  const adapter = new CodexAdapter(command);
  (f.manager as any).agents.codex = adapter;
  try {
    await f.manager.receive(incoming('once-only'));
    await until(() => f.manager.interactions().length === 1, 10000);
    const r = f.manager.interactions()[0]!;
    assert.equal(r.approvalAutomation, 'codex-command-file');
    assert.ok(!r.approvalOptions?.some((o) => o.id === 'auto'));
    f.manager.answer(r.sessionId, r.id, { allow: true });
    await f.manager.idle();
    const trace = readFileSync(join(f.dir, 'scope-trace.jsonl'), 'utf8')
      .trim()
      .split('\n')
      .map((s) => JSON.parse(s));
    assert.ok(trace.some((m) => m.result?.decision === 'accept'));
    assert.ok(!trace.some((m) => m.result?.decision === 'auto'));
    assert.equal(f.store.get(r.sessionId)?.approvalControl?.mode, undefined);
  } finally {
    await adapter.close();
    await f.cleanup();
  }
});

test('AGY bounded run grant applies only to later requests, excludes other permissions and revokes during the run', async () => {
  const f = fixture();
  try {
    const s = f.store.create(incoming('').route, 'agy', f.dir);
    const command = (detail: string) => ({
      kind: 'approval' as const,
      title: 'Execute',
      detail,
      approvalEvidence: {
        agent: 'agy' as const,
        nativeRequestId: randomUUID(),
        kind: 'command' as const,
        command: '/bin/pwd',
        cwd: f.dir,
      },
      approvalAutomation: 'agy-command-file' as const,
      approvalOptions: approvalChoices(true, true),
    });
    const answers: Answer[] = [];
    let resume!: () => void;
    f.agent.handler = async (run) => {
      const first = run.hooks.ask(command('query table one'), run.signal);
      const second = run.hooks.ask(command('query table two'), run.signal);
      answers.push(...(await Promise.all([first, second])));
      answers.push(await run.hooks.ask(command('edit another file'), run.signal));
      await new Promise<void>((resolve) => {
        resume = resolve;
      });
      await run.hooks.ask(command('query table three'), run.signal);
      await run.hooks.ask(
        {
          kind: 'approval',
          title: 'External authorization',
          detail: '',
          approvalOptions: approvalChoices(),
        },
        run.signal,
      );
    };
    f.manager.submit(s.id, 'work');
    await until(() => f.manager.interactions().length === 2);
    const first = f.manager.interactions()[0]!;
    const second = f.manager.interactions()[1]!;
    f.manager.answer(s.id, first.id, {
      allow: true,
      scope: 'class',
      offerId: first.approvalOffer!.id,
    });
    f.manager.answer(s.id, second.id, { allow: true });
    await until(() => !!resume);
    assert.deepEqual(answers, [{ allow: true }, { allow: true }, { allow: true }]);
    assert.equal(f.store.get(s.id)!.approvalControl?.mode, undefined);
    const other = f.store.create(incoming('', 'alice', 'other').route, 'agy', f.dir);
    assert.equal(other.approvalPolicy, undefined);
    await f.manager.setApprovalPolicy(
      s.id,
      'auto-allow',
      f.manager.approvalPolicyInfo(s.id).revision,
      true,
    );
    assert.equal(f.store.get(s.id)!.approvalPolicy, undefined);
    resume();
    await until(() => f.manager.interactions().length === 1);
    const next = f.manager.interactions()[0]!;
    f.manager.answer(s.id, next.id, { allow: true });
    await until(() => f.manager.interactions().some((q) => q.title === 'External authorization'));
    const auth = f.manager.interactions()[0]!;
    assert.ok(!auth.approvalOptions?.some((o) => o.id === 'auto'));
    assert.throws(() => f.manager.answer(s.id, auth.id, { allow: true, scope: 'auto' }), /不支持/);
    f.manager.answer(s.id, auth.id, { allow: false });
    await f.manager.idle();
    const decisions = f.store
      .events(s.id)
      .filter((e) => e.type === 'decision')
      .map((e) => JSON.parse(e.text));
    assert.equal(decisions.filter((x) => x.automatic).length, 1);
  } finally {
    await f.cleanup();
  }
});
