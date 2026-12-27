import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import {
  createDiffDrawer,
  parseUnifiedDiffFiles,
  filterDiffSections,
  selectableCommitPaths,
  formatCheckpointOption,
} from '../src/web/public/diff-drawer.js';
import { highlightCode } from '../src/web/public/syntax-highlight.js';
import { createTranscriptView } from '../src/web/public/transcript-view.js';
import {
  detectWorkspaceConflicts,
  hasWorkspaceWriter,
} from '../src/web/public/workbench-extras.js';
import { createDashboard } from '../src/web/server.js';
import { fixture } from './helpers.js';
import {
  composerOpsControlIds,
  scriptsControlIds,
  analyticsControlIds,
  diffControlIds,
  doc,
  node,
} from './dashboard-dom.js';

const first = `diff --git a/a.txt b/a.txt
--- a/a.txt
+++ b/a.txt
@@ -1 +1,2 @@
-<script>
+<img onerror=alert(1)>
+++ literal
`;
const second = `diff --git a/old name b/new name
rename from old name
rename to new name
--- a/old name
+++ b/new name
@@ -1,2 +1 @@
--- literal
 context
`;
const files = [
  { path: 'a.txt', status: 'modified' },
  { path: 'new name', status: 'renamed' },
  { path: '.env', sensitive: true, status: 'untracked' },
];
const cp = { runId: '0123456789', files, additions: 2, deletions: 2, at: Date.UTC(2026, 0, 2) };

test('unified patches retain exact sections, excluding metadata from hunk counts', () => {
  const sections = parseUnifiedDiffFiles(first + second);
  assert.deepEqual(
    sections.map(({ path, additions, deletions }) => [path, additions, deletions]),
    [
      ['a.txt', 2, 1],
      ['new name', 0, 1],
    ],
  );
  assert.equal(sections[0]?.header, 'diff --git a/a.txt b/a.txt');
  assert.deepEqual(
    sections.map((s) => s.body),
    [first, second],
  );
  const body = '--- a/x\r\n+++ /dev/null\r\n@@ -1 +0,0 @@\r\n-old\r\n';
  assert.deepEqual(parseUnifiedDiffFiles(body), [
    { path: 'x', header: '', body, additions: 0, deletions: 1 },
  ]);
  assert.deepEqual(parseUnifiedDiffFiles(''), []);
  const quoted = String.raw`diff --git "a/\344\270\255" "b/\344\270\255"`;
  assert.equal(parseUnifiedDiffFiles(quoted)[0]?.path, '中');
});

test('path selection is exact and combines with case insensitive path and content search', () => {
  const sections = parseUnifiedDiffFiles(first + second);
  assert.deepEqual(filterDiffSections(sections, { filePath: 'a.txt' }), [sections[0]]);
  assert.deepEqual(filterDiffSections(sections, { filePath: 'a' }), []);
  assert.deepEqual(filterDiffSections(sections, { query: 'NEW NAME' }), [sections[1]]);
  assert.deepEqual(filterDiffSections(sections, { query: 'oNeRRoR' }), [sections[0]]);
  assert.deepEqual(filterDiffSections(sections, { filePath: 'a.txt', query: 'CONTEXT' }), []);
});

test('sensitive files cannot be selected and checkpoint labels identify turn, size and time', () => {
  assert.deepEqual(selectableCommitPaths(files), ['a.txt', 'new name']);
  assert.match(formatCheckpointOption(cp), /^轮次 #01234567 · 3 文件 \(\+2\/-2\) · .*\d\d:\d\d/);
});

test('creation warns for writable overlaps and sidebar uses canonical server groups', () => {
  const sessions = [
    { id: 'a', status: 'running', workspace: '/repo/' },
    { id: 'b', status: 'running', workspace: '/alias' },
  ];
  const state = { sessions, workspacePaths: { main: '/repo' } };
  assert.ok(hasWorkspaceWriter(state, '/repo/sub'));
  assert.ok(hasWorkspaceWriter(state, 'main'));
  assert.ok(!hasWorkspaceWriter(state, '/repo2'));
  assert.ok(
    !hasWorkspaceWriter(
      { sessions: [{ ...sessions[0], executionPolicy: { boundary: 'read-only' } }] },
      '/repo',
    ),
  );
  assert.equal(detectWorkspaceConflicts(sessions).size, 0);
  const conflicts = detectWorkspaceConflicts(sessions, { a: { count: 2 }, b: { count: 2 } });
  assert.equal(conflicts.get('/repo'), 2);
  assert.equal(conflicts.get('/alias'), 2);
});

test('tool cards highlight literal patches on initial render and in-place edits', async () => {
  const root = node('section');
  const tool = { runId: 'r', id: '1', name: '执行命令', status: 'completed', output: first };
  const view = createTranscriptView(root, {
    node,
    daily: true,
    getState: () => ({}),
    api: async () => ({ events: [{ id: 1, type: 'tool', at: 1, text: JSON.stringify(tool) }] }),
  });
  view.reset('s');
  await view.refresh();
  const item = root.find('tool-item');
  const code = item.find('tool-diff-pre').find('language-diff');
  assert.equal(code.textContent, first);
  for (const token of ['add', 'del', 'hunk']) code.find('tok-diff-' + token);
  assert.equal(item.find('tool-copy-patch').textContent, '复制补丁');
  assert.ok(code.all().every((n) => ['span', '#text'].includes(n.tag)));
  tool.output = '-plain\n+text';
  await view.refresh();
  assert.equal(root.find('tool-item'), item);
  assert.ok(!item.all().some((n) => n.classList.has('tool-copy-patch') || n.tag === 'code'));
  tool.name = '修改文件';
  await view.refresh();
  assert.equal(item.find('language-diff').textContent, tool.output);
  item.find('tok-diff-del');
  item.find('tok-diff-add');
});

test('drawer cancels stale sessions, guards shortcuts and sends confirmed Git operations', async (t) => {
  const controls = new Map(
    diffControlIds.map((id) => [
      id,
      Object.assign(node('div'), {
        value: '',
        disabled: false,
        focus() {},
        options: [node('option'), node('option')],
        querySelector: () => node('span'),
      }),
    ]),
  );
  const get = (id: string) => controls.get('diff-' + id)!;
  get('drawer').hidden = true;
  let dialogOpen = false,
    authorized = false,
    confirmed = false;
  const keydown = t.mock.fn();
  let handleKey: (event: object) => void;
  const document = {
    ...doc,
    getElementById: (id: string) => controls.get(id),
    querySelector: () => dialogOpen,
    addEventListener: (_: string, handler: typeof handleKey) => {
      handleKey = handler;
    },
  };
  Object.defineProperty(globalThis, 'document', { configurable: true, value: document });
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'document');
  });
  let session = { id: 'old', status: 'idle' };
  const pending = Promise.withResolvers<unknown>();
  let stale: AbortSignal;
  const writes: unknown[] = [],
    reads: string[] = [],
    errors: unknown[] = [];
  const refreshState = t.mock.fn();
  const status = {
    isGit: true,
    branch: 'main',
    files,
    dirty: true,
    checkpoints: [cp],
    worktree: { branch: 'test' },
  };
  const drawer = createDiffDrawer({
    getState: () => (authorized ? { sessions: [session] } : undefined),
    getSelectedSession: () => session,
    refreshState,
    highlightCode,
    confirmAction: async () => confirmed,
    copyText: async () => true,
    showError: (e: unknown) => errors.push(e),
    api: async (path: string, body: unknown, signal: AbortSignal) => {
      if (path.includes('/old/')) {
        stale = signal;
        return pending.promise;
      }
      if (body) {
        writes.push([path, body]);
        return { commit: 'abcd1234', safetyRef: 'refs/safety/test' };
      }
      reads.push(path);
      if (path.endsWith('/status')) return status;
      return {
        files: files.slice(0, 2),
        diff: first + second,
        sensitiveOmitted: ['.env'],
        truncated: true,
      };
    },
  });
  const shortcut = () => handleKey({ key: 'd', ctrlKey: true, preventDefault: keydown });
  shortcut();
  authorized = dialogOpen = true;
  shortcut();
  assert.equal(keydown.mock.callCount(), 0);
  dialogOpen = false;
  shortcut();
  assert.equal(keydown.mock.callCount(), 1);
  session = { id: 's', status: 'running' };
  await drawer.sync();
  assert.ok(stale!.aborted);
  pending.resolve({ isGit: false });
  await pending.promise;
  assert.match(get('branch').textContent, /main/);
  assert.match(get('notice').textContent, /隐藏 1 .*截断/);
  assert.equal(get('worktree-remove').disabled, true);
  assert.ok(get('commit-msg').disabled);
  assert.ok(get('files').textContent.includes('🔒'));
  session.status = 'idle';
  await drawer.sync();
  assert.equal(reads.length, 4);
  const choose = () => {
    const box = get('files').children[0]!.children[0]!;
    Object.assign(box, { checked: true }).onchange();
  };
  choose();
  get('commit-msg').value = ' commit ';
  get('commit-msg').oninput();
  await get('commit-form').onsubmit({ preventDefault() {} });
  assert.match(get('status-msg').textContent, /已提交 abcd123/);
  get('scope').value = 'turn';
  get('checkpoint-select').value = cp.runId;
  await get('scope').onchange();
  assert.equal(reads.at(-1), '/sessions/s/git/diff?scope=turn&runId=' + cp.runId);
  await get('revert-btn').onclick!();
  assert.equal(writes.length, 1);
  confirmed = true;
  choose();
  await get('revert-btn').onclick!();
  assert.match(get('status-msg').textContent, /refs\/safety\/test/);
  await get('revert-btn').onclick!();
  await get('worktree-remove').onclick!();
  assert.deepEqual(writes, [
    ['/sessions/s/git/commit', { paths: ['a.txt'], message: 'commit' }],
    ['/sessions/s/git/revert', { runId: cp.runId, paths: ['a.txt'] }],
    ['/sessions/s/git/revert', { runId: cp.runId }],
    ['/sessions/s/git/worktree/remove', { force: true }],
  ]);
  assert.equal(refreshState.mock.callCount(), 4);
  status.isGit = false;
  await get('refresh').onclick!();
  assert.match(get('branch').textContent, /不是 Git 仓库/);
  assert.equal(get('content').textContent, '');
  assert.deepEqual(errors, []);
});

const src = 'src/web/public',
  dist = 'dist/web/public';
test('all 353 prior IDs remain intact and each new control is unique', () => {
  const ids = [...readFileSync(src + '/index.html', 'utf8').matchAll(/\bid="([^"]+)"/g)].map(
    (m) => m[1]!,
  );
  const original = new Set(ids);
  assert.equal(original.size, ids.length);
  for (const id of [
    ...diffControlIds,
    ...analyticsControlIds,
    ...composerOpsControlIds,
    ...scriptsControlIds,
  ])
    assert.ok(original.delete(id), id);
  assert.equal(original.size, 353);
  assert.equal(
    createHash('sha256')
      .update([...original].sort().join('\n') + '\n')
      .digest('hex'),
    'c41cef33241cadd4e7b9e28af118c0b3b234a405e9d132efa3fe4795fc13c855',
  );
});

test('dashboard serves the diff module byte-for-byte', async (t) => {
  const f = fixture();
  const server = createDashboard(f.manager, 'token');
  t.after(async () => {
    server.close();
    await f.cleanup();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const url = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  const response = await fetch(url + '/diff-drawer.js');
  assert.equal(response.status, 200);
  assert.deepEqual(
    Buffer.from(await response.arrayBuffer()),
    readFileSync(src + '/diff-drawer.js'),
  );
});

test('built dashboard includes identical Git UI assets', { skip: !existsSync(dist) }, () => {
  const entries = readdirSync(src, { recursive: true });
  assert.deepEqual(readdirSync(dist, { recursive: true }).sort(), entries.sort());
  for (const file of entries) {
    if (file === 'vendor') continue;
    assert.deepEqual(readFileSync(dist + '/' + file), readFileSync(src + '/' + file), file);
  }
});
