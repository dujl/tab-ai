import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { test } from 'node:test';
import { highlightCode } from '../src/web/public/syntax-highlight.js';
import { renderMarkdown } from '../src/web/public/markdown.js';
import { formatTitleBadge, createNotifier } from '../src/web/public/notifications.js';
import { splitWatchOptions } from '../src/web/public/split-pane.js';
import { buildContinuationDraft } from '../src/web/public/task-structure.js';
import { taskDisplayState, taskDisplayLabel } from '../src/web/public/workbench.js';
import { isHistory } from '../src/web/public/work-navigation.js';
import { createTranscriptView } from '../src/web/public/transcript-view.js';

import {
  node,
  diffControlIds,
  analyticsControlIds,
  composerOpsControlIds,
  scriptsControlIds,
} from './dashboard-dom.js';

test('highlight tokens preserve source, including markup, CRLF and fallback text', () => {
  const code = node('code');
  const cases: [string, string, string[]][] = [
    ['js', 'const str = "<img onerror=1>"; // 你好\r\n', ['keyword', 'string', 'comment']],
    ['ts', 'export const num: number = 10;', ['keyword', 'key', 'number']],
    ['py', 'def run():\n  return "yes" # ok', ['keyword', 'string', 'comment']],
    ['bash', '#!/bin/sh\necho "$HOME"', ['comment', 'keyword', 'string']],
    ['json', '{"ok": true, "n": 3}', ['key', 'keyword', 'number']],
    ['yaml', 'key: 123', ['key', 'number']],
    ['sql', 'SELECT * FROM things WHERE id=10', ['keyword', 'number']],
    ['rust', 'fn main() { let x = 0; }', ['keyword', 'number']],
    ['go', 'func f() { return 1 }', ['keyword', 'number']],
    ['css', 'p { font-size: 12px }', ['key', 'number']],
    ['html', '<div title="x"><!-- test --></div>', ['keyword', 'key', 'comment', 'string']],
    ['diff', '@@ -1 +1 @@\r\n-old\r\n+new\r\n', ['diff-hunk', 'diff-del', 'diff-add']],
    ['', '-before\n+after', ['diff-del', 'diff-add']],
    ['weird', 'const hello = 1', []],
    ['js', 'const x = 1;'.repeat(4000), []],
  ];
  for (const [lang, src, classes] of cases) {
    highlightCode(code, src, lang);
    assert.equal(code.textContent, src);
    assert.ok(code.all().every((e) => ['#text', 'span'].includes(e.tag)));
    for (const name of classes) code.find('tok-' + name);
    if (!classes.length) assert.equal(code.children.length, 1);
  }
});

test('Markdown copy receives literal code and only local image references can hydrate', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const root = node('div'),
    images: unknown[] = [],
    copies: unknown[] = [];
  renderMarkdown(
    root,
    '```js\nconst a = "<script>";\n```\n\n![remote](https://example.org/image.png) ![local](./image.png) ![x](//evil/x.jpg) ![y](./file.txt)',
    {
      onLocalImage: (...args: unknown[]) => images.push(args),
      onCopyCode: (...args: unknown[]) => copies.push(args),
    },
  );
  const figure = root.find('markdown-local-image');
  assert.deepEqual(images, [[{ path: './image.png' }, figure, 'local']]);
  assert.match(root.textContent, /\[图片：remote\]/);
  assert.ok(!root.all().some((e) => e.tag === 'img' || e.tag === 'script'));
  const copy = root.find('code-copy');
  await copy.listeners.get('click')!();
  assert.deepEqual(copies, [['const a = "<script>";', copy]]);
  assert.equal(copy.textContent, '已复制');
  t.mock.timers.tick(1400);
  assert.equal(copy.textContent, '复制代码');
});

test('notifications are opt-in, persist preferences and prioritize attention over progress', async (t) => {
  const storage = new Map<string, string>();
  const baseTitle = '工作台';
  const config = {
    baseTitle,
    read: (k: string) => storage.get(k),
    save: (k: string, v: string) => storage.set(k, v),
  };
  const page = { title: baseTitle, hidden: false };
  let clicked = false,
    focused = false;
  const notices: Notice[] = [];
  class Notice {
    static permission = 'default';
    static async requestPermission() {
      return (this.permission = 'granted');
    }
    onclick?: () => void;
    constructor(
      readonly title: string,
      readonly options: unknown,
    ) {
      notices.push(this);
    }
  }
  for (const [key, value] of Object.entries({
    document: page,
    Notification: Notice,
    window: { focus: () => (focused = true) },
  })) {
    const prior = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { configurable: true, value });
    t.after(() => {
      if (prior) Object.defineProperty(globalThis, key, prior);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  const first = createNotifier(config);
  assert.deepEqual(first.state(), { desktop: false, sound: false });
  first.toggleSound();
  await first.toggleDesktop();
  const saved = createNotifier(config);
  assert.deepEqual(saved.state(), { desktop: true, sound: true });
  for (const [attentionCount, unreadCount, title] of [
    [2, 3, '(2 待处理) · 工作台'],
    [0, 1, '(1 新进展) · 工作台'],
    [0, 0, baseTitle],
  ] as const) {
    assert.equal(formatTitleBadge({ baseTitle, attentionCount, unreadCount }), title);
    saved.updateTitle({ attentionCount, unreadCount });
    assert.equal(page.title, title);
  }
  const info = {
    kind: 'attention',
    title: '问题',
    body: '测试',
    tag: 'a',
    onClick: () => (clicked = true),
  };
  saved.notify(info);
  assert.equal(notices.length, 0);
  page.hidden = true;
  saved.notify(info);
  assert.deepEqual(notices[0]?.options, { body: '测试', tag: 'a' });
  notices[0]!.onclick!();
  assert.ok(focused && clicked);
  await saved.toggleDesktop();
  saved.toggleSound();
  assert.deepEqual(createNotifier(config).state(), { desktop: false, sound: false });
});

test('split picker prioritizes active sessions, excluding primary and unpinned archives', () => {
  const options = splitWatchOptions(
    ['closed', 'closed', 'idle', 'running', 'waiting', 'running'].map((status, i) => ({
      id: String(i),
      status,
      updatedAt: 10 - i,
    })),
    [{ sessionId: '3', id: '147fb207-1234', title: '任务' }],
    '5',
    '1',
    (s: { id: string }) => s.id,
  );
  assert.deepEqual(
    options.map(([id]: string[]) => id),
    ['3', '4', '1', '2'],
  );
  assert.equal(options[0]![1], '● 任务 · #147fb207');
});

test('cancelled and archived records remain historical and continue only under usable parents', () => {
  const parent = { session: { id: 'p', status: 'idle' }, task: { state: 'active' } };
  const tree = { nodes: new Map([['parent', parent]]) };
  const child = {
    parentKey: 'parent',
    title: '检查',
    task: { id: '12345678-extra', state: 'cancelled' },
    session: { id: 'abcdef00-extra', status: 'closed', workspace: '/tmp/test', agent: 'codex' },
  };
  for (const [n, label] of [
    [child, '已取消'],
    [{ ...child, task: { state: 'paused' } }, '已归档'],
    [{ record: { goalState: 'cancelled' } }, '已取消'],
  ] as const) {
    const displayState = taskDisplayState(n, true);
    assert.equal(taskDisplayLabel({ displayState }), label);
    assert.equal(isHistory(n), true);
  }
  const sessionless = buildContinuationDraft(
    {
      task: {
        id: 'cancelled-job',
        state: 'cancelled',
        workspace: '/repo',
        agent: 'codex',
        title: '未启动',
      },
    },
    tree,
  );
  assert.equal(sessionless.workspace, '/repo');
  assert.match(sessionless.objective, /未启动.*#cancelle/);
  const draft = buildContinuationDraft(child, tree);
  assert.equal(draft.parentNode, parent);
  assert.equal(draft.workspace, '/tmp/test');
  assert.equal(draft.agent, 'codex');
  assert.match(draft.objective, /「检查」.*#12345678.*abcdef00.*：\n$/);
  assert.equal(buildContinuationDraft({ ...child, parentKey: '' }, tree).parentNode, undefined);
  parent.session.status = 'closed';
  assert.equal(buildContinuationDraft(child, tree).parentNode, undefined);
  parent.session.status = 'idle';
  parent.task.state = 'cancelled';
  assert.equal(buildContinuationDraft(child, tree).parentNode, undefined);
});

test('live snapshots combine with concurrent deltas, clear and end without disturbing committed tools', async () => {
  const container = node('section');
  const tool = (id: number, status: string, at = id) => ({
    id,
    at,
    type: 'tool',
    text: JSON.stringify({
      runId: 'r',
      id: String(id),
      name: 'read',
      input: 'file',
      status,
      output: status === 'running' ? '' : 'result',
      durationMs: at,
    }),
  });
  let events = [tool(1, 'completed'), tool(2, 'running')];
  let snapshot = Promise.withResolvers<unknown>();
  let signal: AbortSignal;
  const view = createTranscriptView(container, {
    node,
    daily: true,
    getState: () => ({}),
    api: (path: string, _: unknown, s: AbortSignal) => {
      if (path.includes('transcript')) return Promise.resolve({ events });
      assert.equal(path, '/sessions/s/live-stream');
      signal = s;
      return snapshot.promise;
    },
  });
  view.reset('s');
  view.setRunningHint({ tool: 'read' });
  assert.match(container.textContent, /正在执行 read/);
  const delta = (seq: number, kind: string, delta = '', runId = 'r', sessionId = 's') =>
    view.applyStreamDelta({ seq, kind, delta, runId, sessionId });
  const pending = view.hydrateLiveStream();
  delta(3, 'text', 'x');
  delta(4, 'reasoning', 'think');
  delta(4, 'reasoning', 'duplicate');
  delta(5, 'text', 'wrong', 'r', 'other');
  snapshot.resolve({ stream: { runId: 'r', seq: 3, text: 'prefix x', reasoning: '' } });
  await pending;
  const live = container.find('live-stream-msg');
  assert.equal(live.find('body').textContent, 'prefix x');
  const reasoning = live.find('live-reasoning');
  reasoning.open = true;
  assert.match(reasoning.textContent, /think$/);
  delta(5, 'text', ' **end**');
  await Promise.resolve();
  assert.equal(live.find('body').textContent, 'prefix x end');
  assert.equal(live.find('live-reasoning'), reasoning);
  snapshot = Promise.withResolvers();
  snapshot.resolve({ stream: { runId: 'r', seq: 4, text: 'stale', reasoning: '' } });
  await view.hydrateLiveStream();
  assert.equal(live.find('body').textContent, 'prefix x end');
  await view.refresh();
  const group = container.find('tool-run'),
    heading = group.find('tool-heading');
  assert.equal(group.open, true);
  const first = group.children[1]!,
    second = group.children[2]!,
    output = second.find('tool-detail');
  first.open = second.open = true;
  group.open = false;
  group.listeners.get('toggle')!();
  events = [tool(2, 'failed', 9), tool(3, 'running')];
  await view.refresh();
  assert.equal(container.find('tool-run'), group);
  assert.equal(group.find('tool-heading'), heading);
  assert.match(heading.textContent, /3 次.*失败/);
  assert.equal(group.open, false);
  assert.equal(group.children[1], first);
  assert.equal(group.children[2], second);
  assert.equal(second.find('tool-detail'), output);
  assert.match(output.textContent, /result/);
  events = [tool(2, 'completed', 9)];
  await view.refresh();
  assert.equal(group.children[2], second);
  assert.equal(second.find('tool-status').textContent, '已完成');
  assert.ok(first.open && second.open);
  assert.equal(container.children.at(-1), live);
  delta(6, 'clear');
  delta(5, 'text', 'late');
  await Promise.resolve();
  assert.ok(!container.contains(live));
  delta(7, 'text', 'other');
  await Promise.resolve();
  assert.equal(container.find('body').textContent, 'other');
  delta(1, 'text', 'next', 'next');
  delta(8, 'end');
  await Promise.resolve();
  assert.equal(container.find('body').textContent, 'next');
  delta(2, 'end', '', 'next');
  assert.ok(!container.textContent.includes('正在输出'));
  snapshot = Promise.withResolvers();
  const stale = view.hydrateLiveStream();
  view.reset('other');
  assert.equal(signal!.aborted, true);
  snapshot.resolve({ stream: { runId: 'old', seq: 8, text: 'old', reasoning: '' } });
  await stale;
  assert.equal(container.children.length, 0);
});

test('authenticated local image previews release their URLs on reset', async (t) => {
  const root = node('section');
  const revoke = t.mock.method(URL, 'revokeObjectURL');
  const view = createTranscriptView(root, {
    node,
    daily: true,
    getState: () => ({}),
    api: async () => ({
      events: [{ id: 1, at: 1, type: 'assistant', text: '![image](./test.png)' }],
    }),
    apiBlob: async (path: string) => {
      assert.equal(path, '/sessions/s/workspace-document/raw?path=.%2Ftest.png&eventId=1');
      return new Blob(['test']);
    },
  });
  view.reset('s');
  await view.refresh();
  root.find('msg-copy');
  view.reset('other');
  assert.equal(revoke.mock.callCount(), 1);
});

test('all 349 original dashboard IDs remain and all new controls have unique IDs', () => {
  const ids = [
    ...readFileSync('src/web/public/index.html', 'utf8').matchAll(/\bid="([^"]+)"/g),
  ].map((m) => m[1]!);
  const unique = new Set(ids);
  assert.equal(ids.length, unique.size);
  for (const key of [
    'notify-toggle',
    'split-watch-stop',
    'split-watch-resizer',
    'continue-from-task',
    ...diffControlIds,
    ...analyticsControlIds,
    ...composerOpsControlIds,
    ...scriptsControlIds,
  ])
    assert.ok(unique.delete(key), key);
  assert.equal(unique.size, 349);
  const original = [...unique].sort().join('\n') + '\n';
  assert.equal(
    createHash('sha256').update(original).digest('hex'),
    '2c0f44be6310685e4416211ca6b997063d0ac5366224d039bfa964ea86e0f2cb',
  );
});
test(
  'built dashboard ships identical public assets',
  { skip: !existsSync('dist/web/public') },
  () => {
    const files = (dir: string) =>
      readdirSync(dir, { recursive: true, withFileTypes: true })
        .filter((f) => f.isFile())
        .map((f) => f.parentPath.slice(dir.length) + '/' + f.name)
        .sort();
    const src = 'src/web/public',
      dist = 'dist/web/public';
    assert.deepEqual(files(src), files(dist));
    for (const file of files(src))
      assert.deepEqual(readFileSync(dist + file), readFileSync(src + file), file);
  },
);
