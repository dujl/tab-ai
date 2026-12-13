import test from 'node:test';
import assert from 'node:assert/strict';
import { createDashboard } from '../src/web/server.js';
import { searchTasks } from '../src/core/task-search.js';
import { fixture, incoming } from './helpers.js';

const { createHistorySearch } = await import(
  new URL('../src/web/public/history-search.js', import.meta.url).href
);

test('description search ranks concrete objectives above replies and ignores incidental words', async () => {
  const f = fixture();
  try {
    const a = await f.manager.createDashboardTask({
      key: 'main',
      title: '二期验收',
      objective: '核查支付回调造成的重复扣款',
    });
    const b = await f.manager.createDashboardTask({
      key: 'other',
      title: '其他工作',
      objective: '整理回调记录',
    });
    f.store.event(a.sessionId!, 'assistant', '讨论重复扣款和支付回调');
    f.store.event(b.sessionId!, 'assistant', '讨论支付回调和重复扣款');
    const search = (q: string) => searchTasks(f.manager.taskCatalog(), f.store, q);
    for (const q of [
      '之前帮我做的那个检查支付回调有没有重复扣款的任务',
      '重复扣款，支付回调',
      '支付   回调\n重复 扣款',
    ]) {
      const hits = await search(q);
      assert.deepEqual(
        hits.map((h) => [h.key, h.source]),
        [
          [a.key, 'objective'],
          [b.key, 'assistant'],
        ],
      );
      const { snippet, ranges } = hits[0]!;
      assert.ok(ranges.some(([i, j]) => snippet.slice(i, j) === '扣款'));
    }
    assert.equal((await search('订单导出为表格')).length, 0);
    f.store.event(b.sessionId!, 'user', '飞书聊天记录导出到 Excel 表格');
    const [hit] = await search('我想找之前把飞书里的聊天记录导出成表格那次');
    assert.equal(hit?.source, 'user');
    assert.equal(hit?.key, b.key);
    assert.equal((await search('ＥＸＣＥＬ'))[0]?.source, 'user');
    assert.equal(f.agent.inputs.length, 0);
  } finally {
    await f.cleanup();
  }
});

test('authenticated search covers closed and older conversations without exposing tool or prompt data', async () => {
  const f = fixture(),
    server = createDashboard(f.manager, 'token');
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url =
    'http://127.0.0.1:' + (server.address() as { port: number }).port + '/api/task-nodes/search';
  const request = (query: string, auth = true) =>
    fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: auth ? 'Bearer token' : '' },
      body: JSON.stringify({ query }),
    });
  try {
    const s = f.store.create(incoming('').route, 'codex', f.dir);
    f.store.event(s.id, 'user', '梳理退款异常订单');
    f.store.event(
      s.id,
      'user',
      '背景'.repeat(200) + '请把客户订单按月份汇总后导出到表格。' + '其他事项'.repeat(100),
    );
    f.store.event(s.id, 'assistant', '核对完成，单号 Ref-9821');
    f.store.event(
      s.id,
      'user',
      '任务：内部\n目标：整理\n这是一个独立任务 session，内部保留标识\n\n用户本次要求：\n另查季度合并报表',
    );
    for (const type of ['agent_input', 'tool', 'system', 'error', 'agent_tool', 'decision'])
      f.store.event(s.id, type, '内部保留标识');
    for (let i = 0; i < 150; i++) f.store.event(s.id, 'user', '日常跟进');
    f.store.save({ ...s, status: 'closed' });
    const before = f.store.lastEventId(s.id);
    assert.equal((await request('表格', false)).status, 401);
    assert.equal((await request('   ')).status, 400);
    assert.equal((await request('X'.repeat(4097))).status, 400);
    const res = await request('之前将客户订单导出表格，按月份汇总');
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('cache-control'), 'no-store');
    const { hits } = await res.json();
    assert.equal(hits.length, 1);
    assert.equal(hits[0].key, 'session:' + s.id);
    assert.equal(hits[0].source, 'user');
    assert.match(hits[0].snippet, /^….*客户订单.*表格.*…$/u);
    assert.ok(hits[0].snippet.length <= 70);
    for (const [q, source] of [
      ['异常订单 退款', 'objective'],
      ['ref-9821', 'assistant'],
      ['季度合并报表', 'user'],
    ] as const)
      assert.equal((await (await request(q)).json()).hits[0]?.source, source);
    assert.deepEqual(await (await request('内部保留标识')).json(), { hits: [] });
    assert.equal(f.store.lastEventId(s.id), before);
    assert.equal(f.store.get(s.id)?.status, 'closed');
    assert.equal(f.agent.inputs.length, 0);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await f.cleanup();
  }
});

test('typing or clearing invalidates older search requests and deferred keyboard actions', async () => {
  const calls: { query: string; signal: AbortSignal; resolve: (value: unknown) => void }[] = [];
  const api = (_path: string, { query }: { query: string }, signal: AbortSignal) =>
    new Promise((resolve) => calls.push({ query, signal, resolve }));
  const state = createHistorySearch(api, () => {});
  const tick = () => new Promise((resolve) => setTimeout(resolve, 230));
  let opened = 0;
  state.update('拼音', true);
  state.update('旧');
  state.update('旧查询');
  state.whenReady(() => opened++);
  await tick();
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.query, '旧查询');
  state.update('新查询');
  assert.ok(calls[0]?.signal.aborted);
  state.whenReady(() => opened++);
  await tick();
  calls[1]!.resolve({ hits: [{ key: 'new' }] });
  await Promise.resolve();
  calls[0]!.resolve({ hits: [{ key: 'old' }] });
  await Promise.resolve();
  assert.equal(opened, 1);
  assert.deepEqual([...state.hits.keys()], ['new']);
  state.update('再查');
  await tick();
  state.update('');
  calls[2]!.resolve({ hits: [{ key: 'late' }] });
  await Promise.resolve();
  assert.equal(state.pending, false);
  assert.equal(state.hits.size, 0);
  assert.equal(state.error, '');
});
