import assert from 'node:assert/strict';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import {
  createFileLookup,
  createOptions,
  extractMentionTrigger,
  extractSlashTrigger,
  filterSlashCommands,
  shouldAutoAttachPaste,
  findUnmetDependencies,
  formatAttachmentSize,
  syncTextareaHeight,
} from '../src/web/public/composer-enhancements.js';
import { rankPaletteItems } from '../src/web/public/command-palette.js';
import { collectLiveOpsSessions } from '../src/web/public/workbench-extras.js';
import { createWorkNavigation } from '../src/web/public/work-navigation.js';
import { createDashboard } from '../src/web/server.js';
import { node } from './dashboard-dom.js';
import { fixture } from './helpers.js';

test('mentions are caret-local and slash commands require the whole prompt', () => {
  assert.deepEqual(extractMentionTrigger('@', 1), { start: 0, end: 1, query: '' });
  assert.deepEqual(extractMentionTrigger('读一下\n@src/ui 然后', 11), {
    start: 4,
    end: 11,
    query: 'src/ui',
  });
  for (const text of ['hello@foo', '@a@b', 'text @foo ', 'no mention'])
    assert.equal(extractMentionTrigger(text, text.length), null);
  assert.deepEqual(extractSlashTrigger('/', 1), { query: '' });
  assert.deepEqual(extractSlashTrigger('/DIff', 5), { query: 'diff' });
  assert.equal(extractSlashTrigger('/diff', 3), null);
  for (const text of ['/usr/bin', '/diff a', ' /diff', '//', 'diff'])
    assert.equal(extractSlashTrigger(text, text.length), null);
  const commands = [
    { id: 'split', label: '分屏' },
    { id: 'diff', label: 'Git 变更', keywords: ['patch'] },
    { id: 'plan', label: '规划模式' },
    { id: 'new', label: '新建' },
  ];
  assert.deepEqual(filterSlashCommands(commands, 'P'), [commands[1], commands[2], commands[0]]);
  assert.deepEqual(filterSlashCommands(commands, '规划'), [commands[2]]);
  assert.deepEqual(filterSlashCommands(commands, ''), commands);
});

test('long paste opt-out, binary sizes and textarea shrink/reset boundaries', () => {
  const text = '文'.repeat(32768);
  assert.equal(shouldAutoAttachPaste(text, false), false);
  assert.equal(shouldAutoAttachPaste(text + '!', false), true);
  assert.equal(shouldAutoAttachPaste(text + '!', true), false);
  assert.equal(shouldAutoAttachPaste(undefined, false), false);
  assert.equal(shouldAutoAttachPaste('foo', false, 2), true);
  assert.deepEqual([0, 1023, 1024, 1536, 1048576].map(formatAttachmentSize), [
    '0 B',
    '1023 B',
    '1.0 KB',
    '1.5 KB',
    '1.0 MB',
  ]);
  const field = { value: 'x', scrollHeight: 241, style: {} };
  syncTextareaHeight(field);
  assert.deepEqual(field.style, { height: '240px', overflowY: 'auto' });
  field.scrollHeight = 60;
  syncTextareaHeight(field);
  assert.deepEqual(field.style, { height: '60px', overflowY: 'hidden' });
  field.value = '';
  syncTextareaHeight(field);
  assert.deepEqual(field.style, { height: '', overflowY: 'hidden' });
});

test('unmet dependencies preserve order, including missing records, until completed', () => {
  const waiting = { id: 'w', title: '<等待>', state: 'review', sessionId: 'x' };
  assert.deepEqual(findUnmetDependencies(undefined), []);
  assert.deepEqual(
    findUnmetDependencies({ dependencies: ['w', 'c', 'm'] }, [
      { id: 'c', state: 'completed' },
      { ...waiting, other: 1 },
    ]),
    [waiting, { id: 'm', title: '未知任务', state: 'missing', sessionId: undefined }],
  );
});

test('file lookup debounces, aborts and ignores late responses even if transport resolves', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const requests: { path: string; signal: AbortSignal; reply: (data: unknown) => void }[] = [];
  const lookup = createFileLookup(
    (path: string, _: unknown, signal: AbortSignal) =>
      new Promise((reply) => requests.push({ path, signal, reply })),
  );
  const received: unknown[] = [];
  const search = (q: string) =>
    lookup.search('s', q, (files: unknown) => received.push(files), assert.fail);
  search('a');
  search('src/a');
  t.mock.timers.tick(149);
  assert.equal(requests.length, 0);
  t.mock.timers.tick(1);
  assert.equal(requests[0]!.path, '/sessions/s/files?q=src%2Fa&limit=20');
  search('b');
  assert.ok(requests[0]!.signal.aborted);
  t.mock.timers.tick(150);
  requests[1]!.reply({ files: [{ path: 'b' }] });
  requests[0]!.reply({ files: [{ path: 'a' }] });
  await Promise.resolve();
  assert.deepEqual(received, [[{ path: 'b' }]]);
  search('c');
  lookup.cancel();
  t.mock.timers.tick(150);
  assert.equal(requests.length, 2);
});

test('palette ranks command-only, task and workspace matches including full and short IDs', () => {
  const commands = [
    { id: 'plan', label: '规划', keywords: 'readonly' },
    { id: 'diff', label: 'Git' },
  ];
  const task = {
    id: 'ab123456-789',
    sessionId: 'session1-234',
    title: 'Plan tasks',
    agent: 'Codex',
    workspace: '/opt/work',
  };
  const tasks = [task, { id: 'two', title: 'review plan' }];
  const files = [{ path: 'docs/plan' }, { path: 'other.txt' }, { path: 'src/main.ts' }];
  const rank = (query: string) => rankPaletteItems({ query, commands, tasks, files });
  assert.deepEqual(
    rank('> pl').map((i) => i.kind),
    ['command'],
  );
  assert.equal(rank('>readonly')[0]?.id, 'plan');
  for (const query of ['#AB123456', '#session1', task.id, task.sessionId, 'codex', '/opt/work'])
    assert.deepEqual(
      rank(query).map((i) => i.id),
      [task.id],
    );
  assert.deepEqual(
    rank('plan').map((i) => i.kind),
    ['command', 'file', 'task', 'task'],
  );
  assert.equal(rank('smt')[0]?.label, 'src/main.ts');
  assert.deepEqual(rank('>src'), []);
});

test('a delayed file match preserves a keyboard-selected palette action', (t) => {
  const list = Object.assign(node('div'), { id: 'options' });
  const input = Object.assign(node('input'), { removeAttribute() {} });
  const prior = Object.getOwnPropertyDescriptor(globalThis, 'document');
  Object.defineProperty(globalThis, 'document', {
    configurable: true,
    value: {
      createElement: (tag: string) => Object.assign(node(tag), { scrollIntoView() {} }),
    },
  });
  t.after(() => {
    if (prior) Object.defineProperty(globalThis, 'document', prior);
    else Reflect.deleteProperty(globalThis, 'document');
  });
  let chosen;
  const menu = createOptions(input, list, (item: unknown) => (chosen = item));
  const commands = [
    { kind: 'command', id: 'a', label: 'A' },
    { kind: 'command', id: 'b', label: 'B' },
  ];
  menu.render(commands);
  const key = (key: string) => menu.navigate({ key, preventDefault() {}, stopPropagation() {} });
  key('ArrowDown');
  menu.render([{ kind: 'file', label: 'a.txt' }, ...commands], true);
  key('Enter');
  assert.equal(chosen, commands[1]);
});

test('live board uses reported concurrency, counts affected sessions and orders waiting then oldest', () => {
  const sessions = ['running', 'waiting', 'idle', 'running', 'waiting'].map((status, i) => ({
    id: String(i),
    status,
    activeRun: { startedAt: 100 - i },
  }));
  const result = collectLiveOpsSessions({
    sessions,
    concurrency: { active: 3, limit: 0 },
    workspaceConflicts: { 0: { count: 2 }, 3: { count: 2 } },
  });
  assert.deepEqual(
    result.sessions.map((s) => s.id),
    ['4', '1', '3', '0'],
  );
  assert.equal(result.limit, 0);
  assert.equal(result.active, 3);
  assert.equal(result.waitingCount, 2);
  assert.equal(result.conflictCount, 2);
  assert.equal(sessions[0]!.id, '0');
  assert.deepEqual(collectLiveOpsSessions({ sessions: [], concurrency: { limit: 5 } }), {
    sessions: [],
    active: 0,
    limit: 5,
    waitingCount: 0,
    conflictCount: 0,
  });
});

test('workspace groups persist both clicks and automatic reveals, with context severity on rows', (t) => {
  const el = (tag: string, cls?: string, text?: string) =>
    Object.assign(node(tag, cls, text), {
      style: { width: '', setProperty() {} },
      before() {},
      after() {},
      getBoundingClientRect: () => ({ top: 0, bottom: 10, height: 10 }),
    });
  const list = el('div'),
    count = el('span');
  for (const [key, value] of Object.entries({
    document: { getElementById: (id: string) => (id === 'sessions' ? list : count) },
    window: { setInterval() {} },
  })) {
    const prior = Object.getOwnPropertyDescriptor(globalThis, key);
    Object.defineProperty(globalThis, key, { value, configurable: true });
    t.after(() => {
      if (prior) Object.defineProperty(globalThis, key, prior);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  const storage = new Map([
    ['grouped', 'true'],
    ['folded-workspaces', '["/b"]'],
  ]);
  const navigation = createWorkNavigation({
    el,
    filter: el('div'),
    button: (text: string, onclick: () => void, cls: string) =>
      Object.assign(el('button', cls, text), { onclick }),
    read: (k: string) => storage.get(k),
    save: (k: string, v: string) => storage.set(k, v),
    markDrafts() {},
  });
  const roots = ['a', 'b', 'c', 'd'].map((key) => ({
    key,
    title: key,
    children: [],
    record: {},
    session: { id: key, workspace: '/' + key, status: 'idle' },
  }));
  const sidebar = (selectedKey: string) =>
    navigation.sidebar({
      tree: { roots, nodes: new Map(roots.map((n) => [n.key, n])) },
      selectedKey,
      inbox: { attention: [], branches: new Map() },
      historySearch: { hits: new Map() },
      nodeState: () => '空闲',
      sessionUsage: {
        a: { contextPercent: 74, contextShort: '74%' },
        b: { contextPercent: 75, context: '75%' },
        c: { contextPercent: 90, context: '90%' },
      },
    });
  const rows = () => list.all().filter((n) => n.classList.has('work-item'));
  sidebar('a');
  assert.equal(rows().length, 3);
  sidebar('b');
  assert.equal(storage.get('folded-workspaces'), '[]');
  const [a, b, c, d] = rows();
  assert.equal(a!.find('session-ctx-fill').classList.size, 1);
  assert.equal(Reflect.get(a!.find('session-ctx-bar'), 'title'), '上下文 74%');
  b!.find('warn');
  c!.find('danger');
  assert.ok(!d!.all().some((n) => n.classList.has('session-ctx-bar')));
  list.find('work-group').onclick!();
  assert.equal(storage.get('folded-workspaces'), '["/a"]');
  sidebar('b');
  assert.equal(rows().length, 3);
  list.find('work-group').onclick!();
  assert.equal(storage.get('folded-workspaces'), '[]');
});

test('dashboard serves both composer and palette ES modules byte-for-byte', async (t) => {
  const f = fixture();
  const server = createDashboard(f.manager, 'token');
  t.after(async () => {
    server.close();
    await f.cleanup();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  for (const path of ['/composer-enhancements.js', '/command-palette.js']) {
    const response = await fetch(base + path);
    assert.equal(response.status, 200);
    assert.match(response.headers.get('content-type')!, /^text\/javascript/);
    const source = readFileSync('src/web/public' + path, 'utf8');
    assert.equal(await response.text(), source);
    assert.doesNotMatch(source, /innerHTML|outerHTML|insertAdjacentHTML/);
  }
});
