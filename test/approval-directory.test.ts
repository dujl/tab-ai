import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, writeFileSync, symlinkSync, linkSync, renameSync, chmodSync } from 'node:fs';
import { join } from 'node:path';
import { fixture, incoming, until } from './helpers.js';
import { approvalEvidence } from '../src/agents/approval-evidence.js';
import { assessApproval, eligibleApproval, eligibleTurnGrant } from '../src/core/approval-risk.js';
import { approvalChoices } from '../src/core/approval-decisions.js';
import type { Session, Answer, Interaction } from '../src/core/types.js';
import { ApprovalService } from '../src/core/approval-service.js';

function setup(agent: Session['agent'] = 'traecli') {
  const f = fixture();
  const workspace = join(f.dir, 'project'),
    notes = join(f.dir, 'notes');
  mkdirSync(workspace);
  mkdirSync(notes);
  mkdirSync(join(notes, 'sub'));
  f.config.defaultAgent = agent;
  f.config.interactionTimeoutMs = 10000;
  const s = f.store.create(incoming('').route, agent, workspace);
  s.executionPolicy = { version: 1, preset: 'risk', boundary: 'workspace' };
  f.store.save(s);
  return { ...f, s, workspace, notes };
}
function edit(s: Session, file: string, id: string, extra: Record<string, unknown> = {}) {
  const input = {
    threadId: 'thread',
    turnId: 'turn',
    itemId: id,
    changes: [{ path: file, kind: { type: 'update', move_path: null }, diff: 'test' }],
    ...extra,
  };
  return {
    kind: 'approval' as const,
    title: '修改文件',
    detail: id,
    approvalOptions: approvalChoices(true, true),
    approvalEvidence: approvalEvidence(s.agent, id, 'edit', input, id),
  };
}
const grant = (r: Interaction): Answer => ({
  allow: true,
  scope: 'directory',
  offerId: r.approvalOffer!.id,
});

test('TRAE repeated external writes require positive consent per real directory and only return once to native', async () => {
  const f = setup();
  try {
    const answers: Answer[] = [];
    f.agent.handler = async ({ hooks, signal }) => {
      for (const file of ['a.md', 'b.md', 'sub/c.md', 'd.md'])
        answers.push(await hooks.ask(edit(f.s, join(f.notes, file), file), signal));
    };
    await f.manager.receive(incoming('go'));
    await until(() => f.manager.interactions().length === 1);
    const first = f.manager.interactions()[0]!;
    assert.equal(first.approvalRisk!.level, 'high');
    assert.equal(first.approvalRisk!.automatic, false);
    assert.equal(first.approvalRisk!.scope?.directory, f.notes);
    assert.equal(first.approvalRisk!.category, 'directory-edit');
    assert.deepEqual(
      first.approvalOptions!.map((o) => o.id),
      ['allow', 'directory', 'deny'],
    );
    assert.throws(
      () =>
        f.manager.answer(f.s.id, first.id, { allow: true, scope: 'directory', offerId: 'other' }),
      /失效/,
    );
    assert.throws(
      () =>
        f.manager.answer(f.s.id, first.id, {
          allow: true,
          scope: 'class',
          offerId: first.approvalOffer!.id,
        }),
      /不支持/,
    );
    f.manager.answer(f.s.id, first.id, grant(first));
    await until(() => f.manager.interactions().some((r) => r.detail === 'sub/c.md'));
    const third = f.manager.interactions()[0]!;
    assert.equal(third.approvalRuleCount, 2);
    const info = f.manager.approvalPolicyInfo(f.s.id);
    assert.equal(info.grants.length, 1);
    assert.equal(info.grants[0]!.category, 'directory-edit');
    assert.ok(info.grants[0]!.lastUsed);
    assert.ok(info.grants[0]!.label.includes(f.notes));
    f.manager.controlApprovals(
      f.s.id,
      info.revision,
      info.automation.epoch,
      'revoke',
      info.grants[0]!.id,
    );
    assert.throws(() => f.manager.answer(f.s.id, third.id, grant(third)), /失效/);
    f.manager.answer(f.s.id, third.id, { allow: false });
    await until(() => f.manager.interactions().some((r) => r.detail === 'd.md'));
    const fourth = f.manager.interactions()[0]!;
    f.manager.answer(f.s.id, fourth.id, grant(fourth));
    await f.manager.idle();
    assert.deepEqual(answers, [
      { allow: true },
      { allow: true },
      { allow: false },
      { allow: true },
    ]);
    assert.equal(f.manager.approvalPolicyInfo(f.s.id).grants.length, 0);
    const metrics = f.store.approvals.metrics(f.s.id);
    assert.equal(metrics.human, 3);
    assert.equal(metrics.reused, 1);
    assert.equal(metrics.byRule, 0);
    assert.equal(f.store.get(f.s.id)!.workspace, f.workspace);
  } finally {
    await f.cleanup();
  }
});

test('an external read grant covers matching siblings but excludes edits and later turns', async () => {
  const f = setup('codex');
  try {
    for (const n of ['a', 'b']) writeFileSync(join(f.notes, n), 'data');
    const read = (n: string, id: string) => ({
      kind: 'approval' as const,
      title: 'Read',
      detail: id,
      approvalEvidence: approvalEvidence('codex', id, 'read', { file_path: join(f.notes, n) }),
    });
    f.agent.handler = async ({ hooks, signal }) => {
      await Promise.all([hooks.ask(read('a', '1'), signal), hooks.ask(read('b', '2'), signal)]);
      await hooks.ask(read('b', '3'), signal);
      await hooks.ask(edit(f.s, join(f.notes, 'b'), '4'), signal);
    };
    await f.manager.receive(incoming('go'));
    await until(() => f.manager.interactions().length === 2);
    const [a, b] = f.manager.interactions();
    assert.equal(a!.approvalRisk?.category, 'directory-read');
    f.manager.answer(f.s.id, a!.id, grant(a!));
    assert.equal(f.manager.interactions().length, 0);
    assert.throws(() => f.manager.answer(f.s.id, b!.id, { allow: false }), /已结束/);
    await until(() => f.manager.interactions().length === 1);
    const editRequest = f.manager.interactions()[0]!;
    assert.equal(editRequest.detail, '4');
    f.manager.answer(f.s.id, editRequest.id, { allow: false });
    await f.manager.idle();
    f.agent.handler = async ({ hooks, signal }) => {
      await hooks.ask(read('b', '5'), signal);
    };
    await f.manager.receive(incoming('again'));
    await until(() => f.manager.interactions().length === 1);
    const next = f.manager.interactions()[0]!;
    assert.equal(next.detail, '5');
    f.manager.answer(f.s.id, next.id, { allow: false });
    await f.manager.idle();
    assert.equal(f.store.approvals.metrics(f.s.id).reused, 2);
  } finally {
    await f.cleanup();
  }
});

test('directory offers exclude protected and indirect files, system roots, mixed and incomplete operations', async () => {
  const f = setup();
  try {
    const file = join(f.notes, 'a.md');
    writeFileSync(file, 'hello');
    const proposal = edit(f.s, file, 'test').approvalEvidence;
    const risk = assessApproval(f.s, proposal);
    assert.ok(eligibleTurnGrant(risk));
    assert.ok(!eligibleApproval(risk));
    assert.equal(
      new ApprovalService(f.store, { percent: 100, categories: ['workspace-edit'] }).reuseEnabled(
        f.s,
        risk,
      ),
      false,
    );
    assert.equal(new ApprovalService(f.store, { percent: 0 }).reuseEnabled(f.s, risk), false);
    assert.equal(
      new ApprovalService(f.store, { percent: 100, categories: ['directory-edit'] }).reuseEnabled(
        f.s,
        risk,
      ),
      true,
    );
    symlinkSync(file, join(f.notes, 'link'));
    symlinkSync(f.notes, join(f.dir, 'alias'));
    symlinkSync(f.notes, join(f.workspace, 'escape'));
    writeFileSync(join(f.notes, 'exec'), 'x', { mode: 0o755 });
    writeFileSync(join(f.notes, 'hard'), 'x');
    linkSync(join(f.notes, 'hard'), join(f.notes, 'other'));
    const blocked = [
      ...[
        '.env',
        'auth.json',
        'id_rsa',
        'package.json',
        'hidden.key',
        '.hidden',
        '*',
        'link',
        'exec',
        'hard',
        'sub',
        'missing/item',
      ].map((n) => join(f.notes, n)),
      '/etc/example',
      '/usr/local/bin/example',
      '/tmp/example',
      join(f.dir, 'ancestor'),
      join(f.dir, 'alias', 'a.md'),
      join(f.workspace, 'escape', 'a.md'),
      f.notes + '/sub/../a.md',
    ];
    for (const path of blocked)
      assert.equal(
        eligibleTurnGrant(assessApproval(f.s, edit(f.s, path, 'test').approvalEvidence)),
        false,
        path,
      );
    for (const extra of [
      { grantRoot: f.notes },
      { network: true },
      { futureCapability: true },
      { permission: 'edit' },
      { environmentId: 'remote' },
      { changes: [{ path: file, kind: 'delete' }] },
      { changes: [{ path: file, kind: { type: 'update', movePath: join(f.notes, 'b') } }] },
      {
        changes: [
          { path: file, kind: 'update' },
          { path: join(f.workspace, 'new'), kind: 'add' },
        ],
      },
      {
        changes: [
          { path: file, kind: 'update' },
          { path: join(f.notes, 'sub', 'new'), kind: 'add' },
        ],
      },
      {
        changes: [
          { path: file, kind: 'update' },
          { path: join(f.notes, '.env'), kind: 'add' },
        ],
      },
      { changes: [{ path: file, kind: 'update', unknownOperation: true }] },
    ])
      assert.equal(
        eligibleTurnGrant(assessApproval(f.s, edit(f.s, file, 'test', extra).approvalEvidence)),
        false,
        JSON.stringify(extra),
      );
    for (const flag of [
      { requireHuman: 'must ask' },
      { kind: 'command' as const, command: '/bin/cat ' + file, paths: [], cwd: f.workspace },
      { incomplete: true },
      { extraPermissions: true },
    ])
      assert.equal(eligibleTurnGrant(assessApproval(f.s, { ...proposal, ...flag })), false);
    const agy = { ...f.s, agent: 'agy' as const };
    const agyProposal = approvalEvidence('agy', 'a', 'edit', {
      file_path: file,
      Content: 'hello',
      permission: 'edit',
    });
    assert.equal(assessApproval(agy, agyProposal).category, 'directory-edit');
    chmodSync(f.notes, 0o777);
    assert.equal(eligibleTurnGrant(assessApproval(f.s, proposal)), false);
  } finally {
    await f.cleanup();
  }
});

test('changing the target or replacing its directory invalidates a pending grant', async () => {
  const f = setup();
  try {
    const file = join(f.notes, 'a.md');
    writeFileSync(file, 'hello');
    f.agent.handler = async ({ hooks, signal }) => {
      await hooks.ask(edit(f.s, file, 'a'), signal);
    };
    await f.manager.receive(incoming('go'));
    await until(() => f.manager.interactions().length === 1);
    const first = f.manager.interactions()[0]!;
    writeFileSync(file, 'changed');
    assert.throws(() => f.manager.answer(f.s.id, first.id, grant(first)), /变化/);
    renameSync(f.notes, join(f.dir, 'old'));
    mkdirSync(f.notes);
    writeFileSync(file, 'hello');
    const fresh = assessApproval(f.s, edit(f.s, file, 'a').approvalEvidence);
    assert.notEqual(fresh.scope!.key, first.approvalRisk!.scope!.key);
    assert.throws(() => f.manager.answer(f.s.id, first.id, grant(first)), /变化/);
    assert.deepEqual(f.manager.approvalPolicyInfo(f.s.id).grants, []);
    f.manager.answer(f.s.id, first.id, { allow: false });
    await f.manager.idle();
  } finally {
    await f.cleanup();
  }
});

test('Feishu confirms the actual directory and only the owner can answer with the server-bound offer', async () => {
  const { CardRegistry } = await import('../src/channels/cards.js');
  const { larkCard, larkCardAction } = await import('../src/channels/lark-cards.js');
  const { interactionText } = await import('../src/core/interactions.js');
  const f = setup();
  try {
    const file = join(f.notes, 'file');
    f.agent.handler = async ({ hooks, signal }) => {
      await hooks.ask(edit(f.s, file, 'first'), signal);
    };
    await f.manager.receive(incoming('go'));
    await until(() => f.manager.interactions().length === 1);
    const request = f.manager.interactions()[0]!;
    const registry = new CardRegistry();
    const batch = registry.open(incoming(''), request, (_, answer) =>
      f.manager.answer(f.s.id, request.id, answer),
    );
    const card = batch.cards[0]!;
    card.messageId = 'original-card';
    const buttons = larkCard(card).elements.flatMap((e: any) => e.actions ?? []);
    const option = buttons.find((b: any) => b.value.action === 'directory');
    assert.ok(option.confirm.text.content.includes(f.notes));
    assert.ok(
      interactionText(request).includes(
        '/tab approve ' + request.id + ' directory ' + request.approvalOffer!.id,
      ),
    );
    const click = (sender: string) =>
      larkCardAction(registry, {
        operator: { open_id: sender },
        context: { open_message_id: 'original-card', open_chat_id: 'chat-1' },
        action: { value: option.value },
      });
    assert.equal(click('bob').toast.type, 'error');
    assert.equal(click('alice').toast.type, 'success');
    assert.equal(click('alice').toast.type, 'error');
    await f.manager.idle();
    assert.equal(f.store.approvals.records(f.s.id)[0]!.decision.answer.scope, 'directory');
  } finally {
    await f.cleanup();
  }
});
