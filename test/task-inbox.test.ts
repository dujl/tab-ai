import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fixture, incoming } from './helpers.js';
const { taskInbox } = await import(new URL('../src/web/public/dashboard.js', import.meta.url).href);
const { buildSessionTree } = await import(
  new URL('../src/web/public/dashboard.js', import.meta.url).href
);
const s = (id: string, extra: any = {}) => ({
  id,
  title: id,
  agent: 'codex',
  status: 'idle',
  workspace: '/tmp',
  createdAt: 1,
  updatedAt: 1,
  route: {
    platform: 'local',
    account: 'dashboard',
    conversation: 'a',
    thread: '',
    sender: 'owner',
  },
  ...extra,
});

test('inbox groups actual requests, orders deadlines, includes async questions on running children, ignores expired and closed', () => {
  const tree = buildSessionTree({
    sessions: [
      s('main'),
      s('child', { parentSessionId: 'main', status: 'running' }),
      s('later'),
      s('closed', { status: 'closed' }),
      s('idle'),
    ],
    tasks: [],
  });
  const req = (id: string, sessionId: string, kind: string, expiresAt: number) => ({
    id,
    sessionId,
    kind,
    expiresAt,
    createdAt: 5,
  });
  const requests = [
    req('a', 'later', 'approval', 300),
    req('q', 'child', 'question', 200),
    req('b', 'child', 'approval', 250),
    req('old', 'idle', 'question', 99),
    req('c', 'closed', 'approval', 120),
  ];
  const inbox = taskInbox(tree, requests, 100);
  assert.deepEqual(
    inbox.attention.map((e: any) => [e.node.session.id, e.label, e.tab]),
    [
      ['child', '待审批 1 · 待回答 1', 'records'],
      ['later', '待审批 1', 'records'],
    ],
  );
  assert.equal(tree.nodes.get('session:child').parentKey, 'session:main');
  assert.equal(inbox.preparation.length, 0);
  assert.equal(taskInbox(tree, [], 100).attention.length, 0);
});

test('recent prioritizes progress, never browser opens or background tool activity', () => {
  const tree = buildSessionTree({
    sessions: [
      s('tool', { updatedAt: 999 }),
      s('user'),
      s('opened'),
      s('closed', { status: 'closed' }),
    ],
    tasks: [],
  });
  tree.nodes.get('session:user').record = { lastUserAt: 50 };
  assert.deepEqual(
    taskInbox(tree, [], 100).recent.map((n: any) => n.session.id),
    ['user', 'opened', 'tool'],
  );
  tree.nodes.get('session:tool').record = { lastProgressAt: 60 };
  assert.equal(taskInbox(tree, [], 100).recent[0].session.id, 'tool');
});

test('preparation identifies drafts and saved first tasks without flagging all idle histories', () => {
  const tree = buildSessionTree({
    sessions: [
      s('history'),
      s('draft', { creationKey: 'new' }),
      s('init', { pendingInitialTask: 'review first' }),
      s('done', { nativeId: 'native', creationKey: 'new' }),
      s('busy', { status: 'running', pendingInitialTask: 'already starting' }),
    ],
    tasks: [],
  });
  const inbox = taskInbox(tree, [], 100);
  assert.deepEqual(inbox.preparation.map((e: any) => e.node.session.id).sort(), ['draft', 'init']);
});

test('catalog exposes latest real user event rather than system updates without modifying history', async () => {
  const f = fixture();
  try {
    const session = f.store.create(incoming('', 'alice', '').route, 'codex', f.dir);
    f.store.event(session.id, 'user', 'user input');
    const at = f.store.latestEvent(session.id, 'user')!.at;
    f.store.event(session.id, 'system', 'background');
    const before = f.store.events(session.id);
    assert.equal(f.manager.taskCatalog().find((n) => n.sessionId === session.id)!.lastUserAt, at);
    assert.deepEqual(f.store.events(session.id), before);
  } finally {
    await f.cleanup();
  }
});

test('every ancestor sees simultaneous branch approvals without duplicating inbox tasks, leaking siblings or keeping stale requests', () => {
  const tasks = [
    ['root'],
    ['parent', 'root'],
    ['parallel', 'parent'],
    ['other', 'parent'],
    ['sibling', 'root'],
    ['foreign'],
    ['closed', 'parent'],
    ['detached', 'parent'],
  ].map(([id, parentId]) => ({
    id,
    parentId,
    rootId: id === 'foreign' ? 'foreign' : 'root',
    title: id,
    sessionId: id,
    state: 'running',
    route: s('stub').route,
  }));
  const tree = buildSessionTree({
    tasks,
    sessions: tasks.map(({ id }) =>
      s(id!, { status: id === 'closed' || id === 'detached' ? id : 'idle' }),
    ),
  });
  const approval = (id: string, sessionId: string, expiresAt = 200) => ({
    id,
    sessionId,
    kind: 'approval',
    createdAt: 1,
    expiresAt,
  });
  const parent = approval('p', 'parent', 150),
    parallel = approval('g', 'parallel'),
    other = { ...approval('q', 'other'), kind: 'question' };
  const inbox = taskInbox(
    tree,
    [
      parent,
      parallel,
      other,
      approval('s', 'sibling'),
      approval('f', 'foreign'),
      approval('c', 'closed'),
      approval('d', 'detached'),
      approval('expired', 'parallel', 99),
    ],
    100,
  );
  const branch = (id: string) => inbox.branches.get('task:' + id);
  assert.equal(inbox.attention.length, 5);
  assert.equal(branch('root').label, '待审批 3 · 待回答 1');
  assert.equal(branch('parent').label, '待审批 2 · 待回答 1');
  assert.equal(branch('parallel').label, '待审批 1');
  assert.equal(branch('sibling').label, '待审批 1');
  assert.deepEqual(
    branch('parent')
      .requests.map((r: any) => r.id)
      .sort(),
    ['g', 'p', 'q'],
  );
  assert.equal(branch('parent').sources[0].node.key, 'task:parent');
  assert.equal(
    branch('root').sources.find((v: any) => v.node.key === 'task:parallel').requests[0],
    parallel,
  );
  assert.equal(branch('root').requests.includes(parallel), true);
  assert.deepEqual(taskInbox(tree, [parent, parallel], 160).branches.get('task:root').requests, [
    parallel,
  ]);
  assert.equal(taskInbox(tree, [], 160).branches.size, 0);
});

test('legacy pending records distinguish unexpected errors from manual stops and idle conversations', async () => {
  const { taskDisplayState, taskStatusDetail } = await import('../src/web/public/workbench.js');
  const tree = buildSessionTree({
    sessions: [
      s('failed', { status: 'error' }),
      s('stopped', { status: 'interrupted', stopped: true }),
      s('idle'),
    ],
    tasks: [],
  });
  for (const n of tree.nodes.values())
    n.record = { goalState: 'waiting', presentation: { state: 'pending' } };
  const inbox = taskInbox(tree);
  assert.equal(inbox.attention.length, 1);
  const failed = inbox.attention[0].node;
  assert.equal(failed.session.id, 'failed');
  assert.equal(taskDisplayState(failed), 'attention');
  assert.match(taskStatusDetail(failed), /出错/);
  assert.equal(taskDisplayState(tree.nodes.get('session:stopped')), 'paused');
  assert.equal(taskDisplayState(tree.nodes.get('session:idle')), 'paused');
});

test('a legacy inactivity warning appears once and leaves the inbox when extended', async () => {
  const { taskDisplayState, taskStatusDetail } = await import('../src/web/public/workbench.js');
  const { statusText } = await import('../src/core/task-status.js');
  const tree = buildSessionTree({ sessions: [s('silent', { status: 'running' })], tasks: [] });
  const node = tree.nodes.get('session:silent');
  const warning = {
    id: 'w',
    extended: false,
    evidence: '无输出',
    lastActivityAt: 1,
    deadlineAt: 10,
  };
  node.record = { goalState: 'running', presentation: { warning } };
  assert.equal(taskDisplayState(node), 'attention');
  assert.equal(taskStatusDetail(node), '进展未确认');
  assert.equal(statusText({ warning }), '待我处理 · 进展未确认');
  assert.deepEqual(
    taskInbox(tree).attention.map((item: any) => item.label),
    ['进展未确认'],
  );
  assert.equal(
    taskInbox(tree, [{ id: 'a', sessionId: 'silent', kind: 'approval', expiresAt: 200 }], 100)
      .attention.length,
    1,
  );
  warning.extended = true;
  assert.equal(taskInbox(tree).attention.length, 0);
  assert.equal(taskDisplayState(node), 'active');
  assert.match(taskStatusDetail(node), /已延长/);
  assert.match(statusText({ warning }), /^进行中/);
});
