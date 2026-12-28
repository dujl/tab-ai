import assert from 'node:assert/strict';
import { test } from 'node:test';
import { searchTasks } from '../src/core/task-search.js';
import { filterSessionTree } from '../src/web/public/dashboard.js';
import { matchGroup } from '../src/web/public/history-search.js';
import { copyText, nodeIdentifiers, shortId } from '../src/web/public/task-structure.js';

const taskId = '147fb207-3fa1-4c57-aac3-f99ebbdc679a';
const sessionId = 'f68d04af-b053-46a1-be36-d7b82bd7fabc';
const task = { id: taskId };
const session = { id: sessionId };

test('short IDs distinguish delegated sessions and collapse shared IDs', () => {
  for (const value of [null, undefined, 42, '  ']) assert.equal(shortId(value), '');
  assert.equal(shortId('  abc  '), 'abc');
  assert.equal(shortId(' ' + taskId), '147fb207');
  const ids = nodeIdentifiers({ task, session });
  assert.deepEqual(ids, {
    taskId,
    sessionId,
    primaryId: taskId,
    primaryShort: '147fb207',
    taskShort: '147fb207',
    sessionShort: 'f68d04af',
    distinctSession: true,
    badge: '#147fb207',
    summary: '#147fb207 · 会话 f68d04af',
    tooltip: '任务 ID：' + taskId + '\n会话 ID：' + sessionId,
  });
  assert.deepEqual(nodeIdentifiers({ record: { taskId, sessionId } }), ids);
  for (const node of [{ task, session: { id: taskId } }, { task }]) {
    const single = nodeIdentifiers(node);
    assert.equal(single.distinctSession, false);
    assert.equal(single.summary, '#147fb207');
    assert.equal(single.tooltip, '任务 ID：' + taskId);
    assert.equal(single.sessionId, node.session?.id ?? '');
  }
  const plain = nodeIdentifiers({ session });
  assert.equal(plain.primaryId, sessionId);
  assert.equal(plain.badge, '#f68d04af');
  assert.equal(plain.summary, plain.badge);
  assert.equal(plain.tooltip, '会话 ID：' + sessionId);
  assert.equal(nodeIdentifiers({}).badge, '');
});

const fields = { title: '子任务', objective: '', criteria: '' };
const entry = { ...fields, key: 'task:' + taskId, taskId, sessionId };
const store = { *searchMessages() {} };

test('task and session IDs outrank text and highlight only the matching part of the UUID', async () => {
  for (const [query, label, id] of [
    ['147fb207', '任务', taskId],
    ['#147fb207', '任务', taskId],
    ['147FB207', '任务', taskId],
    ['f68d04af', '会话', sessionId],
    ['##F68D04AF', '会话', sessionId],
    [taskId, '任务', taskId],
    ['#' + sessionId, '会话', sessionId],
    ['#3fa1', '任务', taskId],
  ] as const) {
    const text = { ...fields, key: 'task:other', objective: '日志 ' + query };
    const [hit, other] = await searchTasks([text, entry], store, query);
    assert.equal(hit?.key, entry.key);
    assert.equal(hit.source, 'id');
    assert.equal(other?.source, 'objective');
    const prefix = label + ' ID ';
    const match = query.replace(/^#+/, '').toLowerCase();
    const start = prefix.length + id.indexOf(match);
    assert.equal(hit.snippet, prefix + id);
    assert.deepEqual(hit.ranges, [[start, start + match.length]]);
  }
});

test('catalog key fallback ranks prefixes above interior matches and fuzzy text', async () => {
  const tasks = [
    { ...fields, key: 'session:abcd147fb207' },
    { ...fields, key: 'task:other', title: '日志 147fb207' },
    { ...fields, key: 'task:' + taskId },
  ];
  const hits = await searchTasks(tasks, store, '#147fb207');
  assert.deepEqual(
    hits.map((hit) => hit.source),
    ['id', 'id', 'title'],
  );
  assert.equal(hits[0]?.snippet, '任务 ID ' + taskId);
  assert.equal(hits[1]?.snippet, '会话 ID abcd147fb207');
  assert.deepEqual(hits[1]?.ranges, [[10, 18]]);
  assert.deepEqual(await searchTasks([entry], store, '#147'), []);
});

test('local ID filtering and grouping agree before a history search completes', () => {
  for (const data of [{ task, session }, { record: { taskId: taskId.toUpperCase(), sessionId } }]) {
    const node = { ...data, key: 'child', title: '测试', parentKey: 'root' };
    const root = { key: 'root', title: '上级' };
    const tree = {
      nodes: new Map([
        [root.key, root],
        [node.key, node],
      ]),
    };
    const hits = new Map();
    for (const query of [
      '147fb207',
      '#147fb207',
      '  ##147FB207 ',
      'f68d04af',
      '#F68D04AF',
      taskId,
      '#f6',
    ]) {
      const result = filterSessionTree(tree, { query });
      assert.deepEqual([...result.matches], ['child']);
      assert.deepEqual([...result.visible], ['child', 'root']);
      assert.equal(matchGroup(node, query, hits), 0);
    }
    assert.equal(matchGroup(node, '#3FA1', hits), 1);
    assert.equal(filterSessionTree(tree, { query: '#3fa1' }).matches.size, 1);
    for (const query of ['#', '#3fa', '#missing']) {
      assert.equal(matchGroup(node, query, hits), 3);
      assert.equal(filterSessionTree(tree, { query }).matches.size, 0);
    }
  }
});

test('copy uses the full ID and cleans up the LAN fallback even when copying fails', async (t) => {
  for (const key of ['navigator', 'document']) {
    const old = Object.getOwnPropertyDescriptor(globalThis, key);
    t.after(() => {
      if (old) Object.defineProperty(globalThis, key, old);
      else Reflect.deleteProperty(globalThis, key);
    });
  }
  const writeText = t.mock.fn(async (_text: string) => {});
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: { clipboard: { writeText } },
  });
  assert.equal(await copyText(taskId), true);
  assert.deepEqual(writeText.mock.calls[0]?.arguments, [taskId]);
  Object.defineProperty(globalThis, 'navigator', { value: {} });
  const input = {
    value: '',
    style: {},
    focus: t.mock.fn(),
    select: t.mock.fn(),
    remove: t.mock.fn(),
  };
  const focus = t.mock.fn();
  const doc = {
    activeElement: { focus },
    createElement: (tag: string) => {
      assert.equal(tag, 'textarea');
      return input;
    },
    body: { append: t.mock.fn() },
    execCommand: (action: string): boolean => action === 'copy',
  };
  Object.defineProperty(globalThis, 'document', { configurable: true, value: doc });
  assert.equal(await copyText(sessionId), true);
  assert.equal(input.value, sessionId);
  assert.equal(input.select.mock.callCount(), 1);
  doc.execCommand = () => {
    throw new Error('unavailable');
  };
  assert.equal(await copyText(taskId), false);
  assert.equal(input.remove.mock.callCount(), 2);
  assert.deepEqual(focus.mock.calls[1]?.arguments, [{ preventScroll: true }]);
});
