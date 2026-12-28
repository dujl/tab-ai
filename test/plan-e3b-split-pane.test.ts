import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { approvalPresentation } from '../src/agents/approval.js';
import { renderApprovalCardBody } from '../src/web/public/approval-card.js';
import {
  createSplitPaneState,
  formatSplitStatus,
  pickWatchCandidate,
} from '../src/web/public/split-pane.js';
import { createTranscriptView } from '../src/web/public/transcript-view.js';
import { createDashboard } from '../src/web/server.js';
import { fixture, incoming } from './helpers.js';

test('split preferences survive reload, swap and deletion without mutating returned snapshots', () => {
  const storage = new Map([['split-pane', '{broken']]);
  const load = () =>
    createSplitPaneState({
      read: (key: string) => storage.get(key),
      save: (key: string, value: string) => storage.set(key, value),
    });
  const split = load();
  assert.deepEqual(split.get(), { open: false, sessionId: null });
  assert.equal(split.swap('a'), undefined);
  const first = split.toggle('b');
  assert.deepEqual(first, { open: true, sessionId: 'b' });
  assert.deepEqual(split.close(), { open: false, sessionId: 'b' });
  assert.deepEqual(load().get(), split.get());
  assert.deepEqual(split.toggle('c'), first);
  assert.deepEqual(split.openWith('c'), { open: true, sessionId: 'c' });
  assert.equal(split.swap('c'), undefined);
  assert.deepEqual(split.swap('a'), { nextPrimary: 'c', nextPinned: 'a' });
  assert.deepEqual(load().get(), { open: true, sessionId: 'a' });
  const sessions = [
    { id: 'a', status: 'idle' },
    { id: 'c', status: 'running' },
  ];
  assert.equal(split.reconcile(sessions, 'a').sessionId, 'c');
  assert.deepEqual(split.reconcile(sessions.slice(0, 1), 'a'), { open: true, sessionId: null });
  assert.equal(load().get().sessionId, null);
  assert.deepEqual(split.toggle('a'), { open: false, sessionId: null });
});

test('watch defaults prefer active sessions then recency, skipping primary and closed', () => {
  const excluded = [
    { id: 'a', status: 'running', updatedAt: 100 },
    { id: 'b', status: 'closed', updatedAt: 90 },
  ];
  assert.equal(pickWatchCandidate(excluded, 'a'), null);
  const recent = [
    ...excluded,
    { id: 'c', status: 'idle', updatedAt: 50 },
    { id: 'd', status: 'idle', updatedAt: 40 },
  ];
  assert.equal(pickWatchCandidate(recent, 'a'), 'c');
  for (const status of ['running', 'waiting'])
    assert.equal(pickWatchCandidate([...recent, { id: 'e', status, updatedAt: 10 }], 'a'), 'e');
});

test('watch status shows the active tool and elapsed time only while running', () => {
  const session = {
    agent: 'claude',
    activeRun: { tool: '执行命令', startedAt: Date.now() - 125000 },
  };
  assert.deepEqual(formatSplitStatus({ ...session, status: 'running' }), {
    label: '运行中',
    tone: 'running',
    meta: 'Claude Code · 执行命令 · 2m',
  });
  for (const [tone, label] of Object.entries({
    idle: '空闲',
    waiting: '等待处理',
    closed: '已关闭',
  }))
    assert.deepEqual(formatSplitStatus({ ...session, status: tone }), {
      label,
      tone,
      meta: 'Claude Code',
    });
});

class Element {
  children: Element[] = [];
  dataset: Record<string, string> = {};
  classList = new Set<string>();
  onclick?: () => void;
  constructor(
    readonly tag: string,
    readonly className = '',
    readonly text = '',
  ) {}
  get childElementCount() {
    return this.children.length;
  }
  append(...children: Element[]) {
    this.children.push(...children);
  }
  child(name: string) {
    const result = this.children.find((e) => e.className === name);
    assert.ok(result, name);
    return result;
  }
}
const node = (tag: string, className?: string, text?: string) => new Element(tag, className, text);

for (const compact of [false, true])
  test(
    'shared approval scan, redaction and decisions in ' + (compact ? 'drawer' : 'conversation'),
    () => {
      const command = 'TOKEN=privatevalue git status';
      const presentation = approvalPresentation({ command, cwd: '/repo' }, '/repo');
      const summary = presentation.approvalSummary!;
      const fact = { label: '工作目录', value: '/repo' };
      const request = {
        ...presentation,
        sessionId: 'session',
        approvalSummary: { ...summary, facts: [...summary.facts, fact, fact] },
        approvalRisk: { level: 'high', reason: '核对参数', rule: 'path-boundary' },
        approvalContext: { label: '每次申请都问我' },
      };
      const answers: unknown[] = [];
      const card = node('div');
      renderApprovalCardBody(card, request, {
        node,
        compact,
        decide: (answer: unknown) => answers.push(answer),
      });
      assert.equal(card.children[0]?.className, 'approval-risk-banner risk-high');
      assert.equal(card.children[0]?.children[0]?.text, '高风险');
      assert.equal(card.child('approval-heading').children.length, compact ? 1 : 2);
      const preview = card.child('approval-command-preview');
      assert.equal(preview.tag, 'pre');
      assert.equal(preview.text, summary.preview?.text);
      assert.doesNotMatch(preview.text, /privatevalue/);
      assert.deepEqual(
        card.child('approval-facts').children.map((e) => e.text),
        ['工作目录', '/repo', '执行器', 'git'],
      );
      if (!compact) assert.ok(card.child('approval-repeat'));
      const actions = card.child('answers');
      assert.equal(actions.child('primary').dataset.approvalOption, 'allow');
      actions.child('primary').onclick!();
      actions.child('danger').onclick!();
      assert.deepEqual(answers, [{ allow: true }, { allow: false }]);
      assert.equal(card.child('approval-detail').tag, 'details');
      assert.equal(card.child('approval-detail').children.at(-1)?.text, request.detail);
      assert.match(
        card.child('approval-footer').text,
        /^仅按所选范围生效 · 超时自动拒绝 · 策略：每次申请都问我$/,
      );
    },
  );

test('transcript views isolate stage filters, abort late pages and coalesce updates with their own cursors', async () => {
  const calls: { path: string; signal: AbortSignal; resolve: (page: unknown) => void }[] = [];
  const api = (path: string, _: unknown, signal: AbortSignal) =>
    new Promise((resolve) => calls.push({ path, signal, resolve }));
  function view() {
    const container = {
      children: [] as Element[],
      replaceChildren() {
        this.children = [];
      },
      querySelectorAll: () => [],
      insertBefore(element: Element) {
        this.children.push(element);
      },
    };
    return createTranscriptView(container, { api, node, daily: true, getState: () => ({}) });
  }
  const primary = view(),
    watch = view();
  primary.reset('one', 'stage');
  watch.reset('two');
  const first = primary.refresh(),
    stale = watch.refresh();
  watch.reset('three');
  const current = watch.refresh();
  watch.refresh();
  watch.refresh();
  assert.deepEqual(
    calls.map((c) => c.path),
    [
      '/sessions/one/transcript?stage=stage',
      '/sessions/two/transcript',
      '/sessions/three/transcript',
    ],
  );
  assert.equal(calls[1]!.signal.aborted, true);
  assert.equal(calls[0]!.signal.aborted, false);
  const page = (id: number) => ({
    events: [{ id, at: id * 10, type: 'agent_run', text: '' }],
    maxAt: id * 10,
  });
  calls[1]!.resolve(page(456));
  await stale;
  assert.equal(watch.loaded, false);
  calls[0]!.resolve(page(7));
  calls[2]!.resolve(page(12));
  await first;
  const next = primary.refresh();
  assert.equal(calls[3]!.path, '/sessions/three/transcript?after=12&updatedAfter=120&minId=12');
  assert.equal(
    calls[4]!.path,
    '/sessions/one/transcript?after=7&updatedAfter=70&minId=7&stage=stage',
  );
  for (const call of calls.slice(3)) call.resolve({ events: [], maxAt: 0 });
  await Promise.all([current, next]);
  assert.equal(calls.length, 5);
});

const src = 'src/web/public',
  dist = 'dist/web/public';
test('preserves every pre-split DOM ID and adds unique watch controls', () => {
  const html = readFileSync(src + '/index.html', 'utf8');
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]!);
  const unique = new Set(ids);
  assert.equal(unique.size, ids.length);
  // Snapshot of all 335 IDs in the checkout before E3-b.
  const original = `
acceptance-retries action-detail action-dialog action-heading activity-count add-bot
agent agent-plans-filters agent-plans-list agent-plans-more agent-plans-note
agent-plans-panel agent-plans-refresh agent-relay agents agents-page approval-advanced
approval-framework-mode approval-grants approval-native-custom
approval-native-description approval-native-effective approval-native-inherit
approval-native-load approval-native-settings approval-native-source
approval-policy-cancel approval-policy-coverage approval-policy-description
approval-policy-dialog approval-policy-error approval-policy-feedback
approval-policy-feedback-close approval-policy-feedback-open
approval-policy-feedback-text approval-policy-form approval-policy-mode
approval-policy-open approval-policy-quick approval-policy-revoke approval-policy-save
approval-policy-target approval-reader approval-reader-close approval-reader-content
approval-reader-status approval-reader-title attach attention auth-dialog auth-form
begin-session bot-cancel-form bot-dialog bot-form bot-form-error bot-name bot-save
bot-workspace bots-page branch-requests channels child-back child-created child-defaults
child-dismiss child-error child-heading child-new child-open child-parallel child-parent
child-queued child-settings child-tools client-name close-session compact-session
compose-actions compose-hint compose-target composer confirm-dialog confirm-no
confirm-text confirm-yes connection-bots connection-dot connection-host connection-label
connection-sync continuity-count continuity-launch conversation-interactions count
create-child-session empty empty-new error execution-boundary execution-boundary-label
execution-capabilities execution-current execution-description execution-load
execution-preset extend-wait global-inbox-close global-inbox-count global-inbox-drawer
global-inbox-empty global-inbox-filters global-inbox-launch global-inbox-list
global-inbox-summary im-entry-cancel im-entry-check im-entry-check-label im-entry-confirm
im-entry-dialog im-entry-error im-entry-note im-entry-open im-entry-status
im-entry-target initial-task initial-task-text instructions-text interactions
maintenance-close maintenance-description maintenance-dialog maintenance-error
maintenance-items maintenance-refresh maintenance-start maintenance-target
maintenance-title message-queue messages metrics native native-info navigation new
open-session overview-create-task overview-label overview-page pause-task permission-ack
permission-actual permission-advanced permission-choices permission-directory-grants
permission-history permission-native-review permission-other permission-pending
permission-preview permission-summary permission-switch permission-timing
permission-title permission-warning permission-workspace prompt queue-edit
queue-edit-cancel queue-edit-error queue-edit-form queue-edit-save queue-edit-text
queue-edit-title queue-send recent-tasks records-approval-status records-kinds
records-list records-more records-note records-panel records-pending records-refresh
records-search records-usage rename-cancel rename-dialog rename-error rename-form
rename-heading rename-save rename-title reset-cancel reset-confirm reset-dialog
reset-error reset-session reset-target rework-cancel rework-dialog rework-error
rework-form rework-heading rework-send rework-target rework-text root-review
root-review-action root-review-note root-review-rework send session-browser
session-filters session-instructions session-loops session-pending session-settings
session-settings-summary sessions settings-cancel settings-dialog settings-effort
settings-effort-label settings-form settings-message settings-model settings-save
settings-target source status stop stop-wait subtitle switch-client task-agent
task-breadcrumbs task-cancel-form task-context task-context-input task-context-label
task-criteria-input task-detail task-diagnose task-dialog task-form task-form-error
task-form-note task-form-title task-objective-input task-recovery task-recovery-evidence
task-recovery-label task-recovery-status task-recovery-text task-recovery-validation
task-rename task-resume task-save task-source task-source-label task-start-now
task-states task-tabs task-title-input task-workspace-input task-workspace-label title
toggle-browser token-input token-usage-children token-usage-context
token-usage-context-meta token-usage-detail token-usage-history token-usage-lifecycle
token-usage-more token-usage-note token-usage-panel token-usage-progress
token-usage-refresh token-usage-runs token-usage-scope token-usage-summary
token-usage-table transcript-stage turn-warning turn-warning-detail work-agent
work-boundary work-cancel work-context work-create work-create-instructions
work-create-template work-create-title work-criteria work-dir work-dirs work-effort
work-error work-extra work-form work-fullscreen work-goal work-load work-model
work-model-info work-name work-next work-pin work-pin-label work-policy work-queue
work-save work-sidebar work-source work-split work-start work-template-delete
work-template-name work-template-save work-template-status work-template-update
work-toggle-sidebar work-visibility workspace workspace-cancel workspace-dialog
workspace-error workspace-form workspace-path workspace-save workspace-settings
workspace-target
`
    .trim()
    .split(/\s+/);
  assert.equal(new Set(original).size, 335);
  const added = [
    'work-split-watch',
    ...[
      'pane',
      'select',
      'status',
      'swap',
      'close',
      'alert',
      'messages',
      'form',
      'input',
      'send',
      'hint',
    ].map((id) => 'split-watch-' + id),
  ];
  for (const id of [...original, ...added]) assert.ok(unique.has(id), id);
});

test(
  'built public directory contains exactly the source bytes',
  { skip: !existsSync(dist) },
  () => {
    const files = (dir: string) =>
      readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((e) => e.isFile())
        .map((e) => e.parentPath.slice(dir.length) + '/' + e.name)
        .sort();
    assert.deepEqual(files(dist), files(src));
    for (const name of files(src))
      assert.deepEqual(readFileSync(dist + name), readFileSync(src + name), name);
  },
);

test('both dashboard entries serve watch modules with gzip and ETags, and replies target the pin once', async (t) => {
  const f = fixture();
  const server = createDashboard(f.manager, 'token');
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await f.cleanup();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  for (const path of ['/', '/work', '/split-pane.js', '/approval-card.js', '/transcript-view.js']) {
    const response = await fetch(base + path, { headers: { 'Accept-Encoding': 'gzip' } });
    assert.equal(response.status, 200);
    assert.ok(response.headers.get('etag'));
    assert.equal(response.headers.get('content-encoding'), 'gzip');
    assert.equal(
      await response.text(),
      readFileSync(src + (path.endsWith('.js') ? path : '/index.html'), 'utf8'),
    );
  }
  const primary = f.store.create(incoming('').route, 'codex', f.dir);
  const pin = f.store.create(incoming('', 'alice', 'other').route, 'codex', f.dir);
  const body = JSON.stringify({ key: randomUUID(), text: 'quick reply' });
  for (const action of ['message', 'messages']) {
    const response = await fetch(base + '/api/sessions/' + pin.id + '/' + action, {
      method: 'POST',
      body,
      headers: { Authorization: 'Bearer token', 'Content-Type': 'application/json' },
    });
    assert.equal(response.status, 200, await response.text());
    await f.manager.idle();
  }
  assert.equal(f.agent.inputs.length, 1);
  assert.equal(f.store.latestEvent(pin.id, 'user')?.text, 'quick reply');
  assert.equal(f.store.latestEvent(primary.id, 'user'), undefined);
});
