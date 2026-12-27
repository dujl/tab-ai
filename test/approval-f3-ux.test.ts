import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { approvalPresentation } from '../src/agents/approval.js';
import { approvalControlModes } from '../src/core/approval-control.js';
import { approvalChoices } from '../src/core/approval-decisions.js';
import { interactionText } from '../src/core/interactions.js';
import { approvalEvidence } from '../src/agents/approval-evidence.js';
import { approvalSummaryText } from '../src/core/approvals.js';
import { executionBoundaries, executionPresets } from '../src/core/execution-policy.js';
import type { Answer, Interaction } from '../src/core/types.js';
import { CardRegistry } from '../src/channels/cards.js';
import { DingTalkChannel } from '../src/channels/dingtalk.js';
import { dingCardAction } from '../src/channels/dingtalk-cards.js';
import { larkCard } from '../src/channels/lark-cards.js';
import { WecomChannel } from '../src/channels/wecom.js';
import { wecomCard, wecomCardAction } from '../src/channels/wecom-cards.js';
import {
  approvalReason,
  permissionModes,
  permissionBoundaries,
} from '../src/web/public/approval-policy-save.js';
import { fixture, incoming, until } from './helpers.js';

test('execution policy, legacy controls and Web share the same choices and rule names', () => {
  const presets = {
    inherit: '使用 Agent 默认设置',
    ask: '每次申请都问我',
    risk: '常规操作自动批准',
    'native-auto': '交给 Agent 审查',
    quiet: '不再询问',
  };
  const ranges = {
    inherit: '沿用默认范围',
    'read-only': '只读',
    workspace: '工作区内可写',
    sandbox: '启用终端沙箱',
    unrestricted: '不限边界（关闭沙箱）',
  };
  const labels = (choices: readonly { id: string; label: string }[]) =>
    Object.fromEntries(choices.map(({ id, label }) => [id, label]));
  assert.deepEqual(labels(executionPresets), presets);
  assert.deepEqual(labels(executionBoundaries), ranges);
  for (const { id, label } of executionPresets) assert.equal(permissionModes[id][0], label);
  for (const { id, label } of executionBoundaries) assert.equal(permissionBoundaries[id][0], label);
  assert.deepEqual(labels(approvalControlModes), {
    'risk-based': presets.risk,
    manual: presets.ask,
    native: presets.inherit,
  });
  assert.deepEqual(
    ['sandbox-bypass', 'remote-code-exec', 'data-exfiltration', 'workspace-read-command'].map(
      approvalReason,
    ),
    ['绕过沙箱启动子 Agent', '下载并直接执行脚本', '疑似外发本地数据', '工作区只读命令'],
  );
});

type Scope = 'class' | 'directory' | 'session';
const scopes = {
  class: '本轮允许此类',
  directory: '本轮允许编辑此目录',
  session: '本会话允许此类',
};
function request(scope?: Scope): Interaction {
  return {
    id: randomUUID(),
    sessionId: randomUUID(),
    kind: 'approval',
    title: '原生请求',
    createdAt: Date.now(),
    expiresAt: Date.now() + 60000,
    ...approvalPresentation(
      { command: 'git status --short', cwd: '/work', reason: '核对变更' },
      '/work',
    ),
    approvalRisk: {
      level: 'high',
      rule: 'path-boundary',
      reason: '工作区外操作',
      version: '3',
      fingerprint: 'fixture',
      automatic: false,
    },
    approvalContext: { label: '每次申请都问我', description: 'test' },
    approvalOffer: scope ? { id: 'bound', epoch: 1 } : undefined,
    approvalOptions: [
      { id: 'allow', label: '允许本次' },
      ...(scope ? [{ id: scope, label: scopes[scope], description: '指定范围' }] : []),
      { id: 'deny', label: '拒绝' },
    ],
  };
}

test('risk comes first, command is visible once and directory mismatches remain explicit', () => {
  const r = request();
  const summary = r.approvalSummary!;
  assert.deepEqual(summary.preview, {
    kind: 'command',
    text: 'git status --short',
    truncated: false,
  });
  assert.deepEqual(summary.facts[0], { label: '命令预览', value: 'git status --short' });
  assert.deepEqual(
    summary.facts.filter((f) => f.label.includes('目录')),
    [{ label: '工作目录', value: '/work' }],
  );
  const text = approvalSummaryText(r);
  assert.ok(
    text.startsWith(
      '🔴 高风险 · 工作区外操作\n' + summary.operation + '\n命令预览：git status --short\n',
    ),
  );
  assert.match(text, /Agent 申请原因：核对变更/);
  assert.equal(text.match(/git status/g)?.length, 1);
  for (const [level, label] of [
    ['low', '🔵 常规操作'],
    ['medium', '🟠 需要确认'],
    ['unknown', '🟠 待确认'],
  ] as const) {
    r.approvalRisk!.level = level;
    assert.ok(approvalSummaryText(r).startsWith(label + ' · '));
  }
  const other = approvalPresentation({ cwd: '/other', command: 'ls' }, '/work').approvalSummary!;
  assert.deepEqual(
    other.facts.filter((f) => f.label.includes('目录')),
    [
      { label: '本次执行目录', value: '/other' },
      { label: '会话默认目录', value: '/work' },
    ],
  );
  assert.match(other.caution!, /不同/);
});

test('command previews mask before clipping and preserve complete native detail', () => {
  const command = 'TOKEN=privatevalue git status\n\necho β\necho γ\necho hidden';
  const { approvalSummary, detail } = approvalPresentation({ command }, '/work');
  assert.ok(detail.includes(command));
  assert.equal(approvalSummary!.preview!.truncated, true);
  assert.equal(approvalSummary!.preview!.text.split('\n').length, 3);
  assert.doesNotMatch(JSON.stringify(approvalSummary), /privatevalue|hidden/);
  const long = approvalPresentation(
    { command: 'echo ' + '🙂'.repeat(221) },
    '/work',
  ).approvalSummary!;
  assert.ok(long.preview?.truncated);
  assert.equal(Array.from(long.preview!.text).length, 220);
  assert.ok(long.preview!.text.isWellFormed());
});

test('file previews count edits and writes without exposing content or counting patch headers', () => {
  for (const [input, kind, text] of [
    [{ file_path: 'f', old_string: 'old\n', new_string: 'one\ntwo\n' }, 'diff', '+2 / -1 行'],
    [{ file_path: 'f', Target: 'old', Replacement: '' }, 'diff', '+0 / -1 行'],
    [{ file_path: 'f', CodeContent: 'one\ntwo' }, 'files', '写入 2 行'],
    [{ file_path: 'f', Content: 'one\n' }, 'files', '写入 1 行'],
    [
      {
        file_path: 'f',
        Edits: [
          { Target: 'old', Replacement: 'one' },
          { Target: 'old', Replacement: 'two' },
        ],
      },
      'diff',
      '+2 / -2 行',
    ],
    [
      {
        changes: {
          a: { unified_diff: '--- a\n+++ b\n@@ -1 +1 @@\n-old\n+one' },
          b: { diff: '+two' },
        },
      },
      'diff',
      '+2 / -1 行',
    ],
    [
      {
        changes: [
          { path: 'a', kind: 'delete' },
          { path: 'b', kind: 'update' },
        ],
      },
      'files',
      '涉及 2 个文件',
    ],
  ] as const) {
    const s = approvalPresentation(input, '/work').approvalSummary!;
    assert.equal(s.preview?.kind, kind);
    assert.equal(s.preview?.text, text);
    assert.ok(s.facts.some((f) => f.value === text));
    assert.doesNotMatch(JSON.stringify(s), /old|one|two/);
  }
});

test('manager drops redundant cancellation only for ordinary approvals with a denial', async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  assert.equal(approvalChoices(true)[1]!.label, scopes.session);
  f.agent.handler = async ({ hooks, signal }) => {
    for (const mode of ['both', 'cancel', 'elicitation']) {
      await hooks.ask(
        {
          kind: 'approval',
          title: mode,
          detail: '',
          approvalOptions: approvalChoices(false, true).filter(
            (o) => mode !== 'cancel' || o.id !== 'deny',
          ),
          ...(mode === 'elicitation'
            ? { elicitation: { serverName: 'test', mode: 'url' as const } }
            : {}),
        },
        signal,
      );
    }
  };
  await f.manager.receive(incoming('go'));
  for (const [title, expected] of [
    ['both', ['allow', 'deny']],
    ['cancel', ['allow', 'cancel']],
    ['elicitation', ['allow', 'deny', 'cancel']],
  ] as const) {
    await until(() => f.manager.interactions()[0]?.title === title);
    const r = f.manager.interactions()[0]!;
    assert.deepEqual(
      r.approvalOptions?.map((o) => o.id),
      expected,
    );
    f.manager.answer(
      r.sessionId,
      r.id,
      title === 'both' ? { allow: false } : { allow: false, cancel: true },
    );
  }
  await f.manager.idle();
});

test('a session alternative stays explicit and is invalidated with its turn offer', async (t) => {
  const f = fixture();
  t.after(f.cleanup);
  const s = f.store.create(incoming('').route, 'codex', f.dir);
  f.agent.handler = async ({ hooks, signal }) => {
    await hooks.ask(
      {
        kind: 'approval',
        title: 'Read',
        detail: 'pwd',
        approvalEvidence: approvalEvidence('codex', 'first', 'command', {
          command: 'pwd',
          cwd: f.dir,
        }),
        approvalOptions: approvalChoices(true, true),
      },
      signal,
    );
  };
  f.manager.submit(s.id, 'go');
  await until(() => f.manager.interactions().length === 1);
  const r = f.manager.interactions()[0]!;
  assert.deepEqual(
    r.approvalOptions?.map((o) => o.id),
    ['allow', 'class', 'deny'],
  );
  assert.equal(r.approvalOffer?.sessionOption?.label, scopes.session);
  assert.ok(interactionText(r).includes('/tab approve ' + r.id + ' session'));
  const info = f.manager.approvalPolicyInfo(s.id);
  f.manager.controlApprovals(s.id, info.revision, info.automation.epoch, 'pause');
  const paused = f.manager.interactions()[0]!;
  assert.equal(paused.approvalOffer, undefined);
  assert.ok(!interactionText(paused).includes('/tab approve ' + r.id + ' session'));
  assert.throws(() => f.manager.answer(s.id, r.id, { allow: true, scope: 'session' }), /失效/);
  f.manager.answer(s.id, r.id, { allow: false });
  await f.manager.idle();
});

for (const scope of [undefined, 'class', 'directory', 'session'] as const)
  test(
    'DingTalk delivers interactive approvals and binds callbacks for ' + (scope ?? 'once'),
    async (t) => {
      const channel = new DingTalkChannel(
        {
          id: 'ding',
          type: 'dingtalk',
          clientIdEnv: 'ID',
          clientSecretEnv: 'SECRET',
          allowedUsers: ['alice'],
          cardTemplateId: 'fixture',
        },
        () => 'fixture',
      );
      t.after(() => channel.stop());
      const message = incoming('');
      message.route.platform = 'dingtalk';
      const target = {
        conversation: 'chat-1',
        spaceId: 'alice',
        spaceType: 'IM_ROBOT',
        robotCode: 'bot',
        expires: Date.now() + 60000,
      };
      const registry = new CardRegistry();
      const targets = new Map();
      let sent: any;
      Object.assign(channel, {
        cards: registry,
        cardTargets: targets,
        cardRecipients: new Map([[JSON.stringify(['chat-1', 'alice']), target]]),
        async cardApi(method: string, path: string, body: unknown) {
          if (method === 'POST') {
            assert.equal(path, '/createAndDeliver');
            sent = body;
          }
          return { result: { deliverResults: [{ success: true }] } };
        },
      });
      const answers: Answer[] = [];
      const delivery = await channel.sendInteraction(message, request(scope), (_, a) =>
        answers.push(a),
      );
      assert.ok(delivery);
      const data = sent.cardData.cardParamMap;
      assert.equal(data.scopeAction, scope ?? '');
      assert.equal(data.scopeLabel, scope ? scopes[scope] : '');
      assert.match(data.body, /^🔴 高风险 .*\n.*\n命令预览：git status/);
      assert.doesNotMatch(data.hint, /\n/);
      const click = (action: string) =>
        dingCardAction(
          registry,
          {
            ...target,
            outTrackId: sent.outTrackId,
            userId: 'alice',
            content: JSON.stringify({ cardPrivateData: { params: { action } } }),
          },
          targets,
        );
      assert.ok(click('details').details);
      assert.ok(click(scope === 'session' ? 'class' : 'session').userPrivateData);
      assert.deepEqual(answers, []);
      assert.ok(click(scope ?? 'allow').cardData);
      assert.deepEqual(answers, [
        {
          allow: true,
          ...(scope ? { scope } : {}),
          ...(scope && scope !== 'session' ? { offerId: 'bound' } : {}),
        },
      ]);
      await delivery.close('done');
    },
  );

test('WeCom sends a directory card with a single working directory, risk, preview and bound action', async (t) => {
  const channel = new WecomChannel(
    { type: 'wecom', id: 'wecom', allowedUsers: ['alice'], botIdEnv: 'ID', secretEnv: 'SECRET' },
    () => 'fixture',
  );
  t.after(() => channel.stop());
  const registry = new CardRegistry();
  let sent: any;
  Object.assign(channel, {
    cards: registry,
    client: {
      disconnect() {},
      async sendMessage(_: string, body: unknown) {
        sent = body;
        return { errcode: 0 };
      },
    },
  });
  const message = incoming('');
  message.route.platform = 'wecom';
  const r = request('directory');
  r.approvalRisk!.scope = {
    key: 'notes',
    directory: '/notes',
    label: '新建或修改「/notes」下的直属普通文件',
  };
  const answers: Answer[] = [];
  const delivery = await channel.sendInteraction(message, r, (_, a) => answers.push(a));
  assert.ok(delivery);
  assert.equal(sent.msgtype, 'template_card');
  const card = sent.template_card;
  assert.deepEqual(
    card.button_list.map((b: any) => b.key),
    ['allow', 'directory', 'deny', 'details'],
  );
  assert.match(card.sub_title_text, /^🔴 高风险 · 工作区外操作\ngit status --short/);
  assert.ok(!card.sub_title_text.includes(card.main_title.title));
  assert.ok(card.horizontal_content_list.some((f: any) => f.value.includes('/notes')));
  assert.ok(card.horizontal_content_list.length <= 6);
  assert.deepEqual(
    card.horizontal_content_list.filter((f: any) => f.keyname.includes('目录')),
    [{ keyname: '工作目录', value: '/work' }],
  );
  const legacy = wecomCard({
    id: 'legacy',
    request: { ...r, approvalSummary: undefined },
    index: 0,
    count: 1,
  });
  assert.equal(legacy.horizontal_content_list!.filter((f) => f.keyname === '工作目录').length, 1);
  const result = wecomCardAction(registry, {
    from: { userid: 'alice' },
    chatid: 'chat-1',
    chattype: 'group',
    event: { eventtype: 'template_card_event', task_id: card.task_id, event_key: 'directory' },
  });
  assert.ok(result?.ok);
  assert.deepEqual(answers, [{ allow: true, scope: 'directory', offerId: 'bound' }]);
  await delivery.close('done');
});

test('WeCom shows line counts and file targets without duplicating the title', () => {
  const r = {
    ...request(),
    ...approvalPresentation(
      { file_path: '/work/x', cwd: '/work', old_string: 'one', new_string: 'two\nthree' },
      '/work',
    ),
  };
  const card = wecomCard({ id: 'file', request: r, index: 0, count: 1 });
  assert.match(card.sub_title_text!, /工作区外操作\n\+2 \/ -1 行/);
  assert.ok(card.horizontal_content_list?.some((row) => row.value === '/work/x'));
  assert.ok(!card.sub_title_text!.includes(card.main_title!.title!));
});

test('Lark keeps decision and utility rows separate with a one-line note', () => {
  for (const scope of [undefined, 'class'] as const) {
    const prompt = new CardRegistry().open(incoming(''), request(scope), () => {}, {
      async openExecutionPolicy() {},
    }).cards[0]!;
    const elements = larkCard(prompt).elements as any[];
    const rows = elements
      .filter((e) => e.tag === 'action')
      .map((e) => e.actions.map((a: any) => a.value.action));
    assert.deepEqual(rows, [
      scope ? ['allow', scope, 'deny'] : ['allow', 'deny'],
      ['details', 'execution-policy'],
    ]);
    const note = elements.find((e) => e.tag === 'note').elements[0].content;
    assert.ok(note.includes('/tab inspect ' + prompt.request.id));
    assert.doesNotMatch(note, /\n/);
  }
});

test('both permission axes and grant revocation are outside the compatibility panel', () => {
  const html = readFileSync(new URL('../src/web/public/index.html', import.meta.url), 'utf8');
  const form = html.split('id="approval-policy-form"')[1]!.split('</form>')[0]!;
  const advanced = form.match(/<details id="permission-advanced">[\s\S]*?<\/details>/)![0];
  assert.match(advanced, /高级诊断与旧版兼容设置/);
  for (const id of [
    'permission-other',
    'approval-advanced',
    'approval-native-effective',
    'execution-capabilities',
    'execution-load',
  ])
    assert.ok(advanced.includes('id="' + id + '"'));
  for (const id of [
    'permission-choices',
    'execution-boundary-label',
    'execution-description',
    'approval-grants',
    'approval-policy-revoke',
  ])
    assert.ok(form.replace(advanced, '').includes('id="' + id + '"'));
});
