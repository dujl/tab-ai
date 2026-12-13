import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  clues,
  clearMatch,
  intent,
  rank,
  wantsTakeover,
  type Searchable,
} from '../src/core/chat-takeover.js';

const now = new Date(2026, 11, 13, 12).getTime();
const history = {
  searchMessages(): never {
    throw Error('chat lookups must not read message history');
  },
};
function row(key: string, title: string, extra: Partial<Searchable> = {}): Searchable {
  return {
    key,
    title,
    web: true,
    root: true,
    path: title,
    objective: '',
    created: now - 1000,
    activity: now,
    ...extra,
  };
}
const find = (phrase: string, ...rows: Searchable[]) => rank(rows, history, clues(phrase, now));

test('takeover recognizes compact, spaced, mixed case and full-width designations, preserving ties', async () => {
  const rows = [
    row('b', 'B 型开发'),
    row('a1', 'Ａ　型开发', { activity: now - 100 }),
    row('a2', 'A型开发'),
    row('notes', 'A 型开发记录'),
    row('other', '交付清单', { objective: '跟进 A 型开发' }),
  ];
  for (const query of [
    '接管 A 型开发',
    '接管Ａ型开发',
    '工作台 a型 开发',
    '帮我接管在电脑上创建的A型开发任务',
  ]) {
    assert.deepEqual(await find(query, ...rows), ['a2', 'a1']);
  }
  assert.deepEqual(await find('接管B型开发', ...rows), ['b']);
});
test('fuzzy matching must not drop the letter when only adjacent development titles exist', async () => {
  const other = [
    row('b', 'B型开发', { objective: '参照 A 型开发' }),
    row('ba', 'BA 型开发'),
    row('dev', '开发计划'),
  ];
  assert.deepEqual(await find('接管 A 型开发', ...other), []);
  assert.deepEqual(await find('接管 A 型开发', ...other, row('a', '新版Ａ型开发评审')), ['a']);
  assert.deepEqual(
    await find('接管A型开发', ...other, row('goal', '本月排期', { objective: '完成 A 型开发' })),
    ['goal'],
  );
});
test('a verb inside a title survives parsing, while a generic description still offers choices', async () => {
  const rows = [
    row('a', '订单接管'),
    row('b', '核对订单'),
    row('c', '订单接管说明'),
    row('d', '订单接管', { web: false }),
  ];
  for (const text of ['订单接管', '接管订单接管', '帮我接管在电脑上创建的「订单接管」']) {
    assert.equal(clues(text).terms, '订单接管');
  }
  assert.deepEqual(await find('接管工作台 订单接管', ...rows), ['a']);
  assert.deepEqual(await find('接管工作台优化', row('e', '优化'), row('f', '工作台优化')), ['f']);
  assert.deepEqual(await find('订单接管', ...rows), ['a', 'd']);
  assert.deepEqual(await find('帮我接管在电脑上创建的订单任务', ...rows), ['a', 'b', 'c']);
  assert.deepEqual(await find('接管订单任务', ...rows, row('t', '订单任务')), ['t']);
  const mixed = clues('接管订单接管并继续执行第二步');
  assert.equal(mixed.terms, '订单接管');
  assert.equal(mixed.draft, '继续执行第二步');
});
test('workbench scope and creation time apply before selecting any exact match', async () => {
  const query = '找一下今天在电脑上创建的所有任务';
  assert.equal(intent(query), 'takeover ' + query);
  assert.equal(clues(query).terms, '');
  const rows = [
    row('web', '支付结果'),
    row('child', '支付校验', { root: false }),
    row('chat', '支付', { web: false }),
    row('old', '支付', { created: now - 86400000 }),
  ];
  assert.deepEqual(await find(query, ...rows), ['web', 'child']);
  assert.deepEqual(await find('接管今天电脑上创建的支付任务', ...rows), ['web', 'child']);
  assert.deepEqual(await find('接管工作台 只看主任务', ...rows), ['web', 'old']);
});
test('only a tightly scoped workbench task request recovers the dictation mistake', () => {
  const voice = '帮我借款，在电脑上创建的订单任务';
  const op = intent(voice);
  assert.equal(op, 'takeover 接管在电脑上创建的订单任务');
  assert.equal(clues(voice).terms, '订单');
  assert.equal(clues(voice).draft, '');
  assert.equal(wantsTakeover(voice), false);
  assert.equal(clearMatch(row('a', '订单接管'), clues(voice, now)), false);
  for (const normal of [
    '帮我借款',
    '帮我借款一万元',
    '帮我借款，在电脑上申请贷款',
    '帮我借款，在电脑上创建的订单任务，然后继续执行第二步',
    '继续',
    '继续主任务',
    '继续执行第二步',
    '找回密码',
    '打开网页',
    '查找电脑上的数据文件',
    '实现接管验证界面',
  ]) {
    assert.equal(intent(normal), undefined, normal);
  }
  assert.equal(intent('接管 A 型开发'), 'takeover 接管 A 型开发');
});

test('natural directory requests distinguish the whole DM from its web tasks', () => {
  for (const text of [
    '我的任务',
    '看看我的任务列表',
    '我有哪些任务？',
    '可以接管哪些任务',
    '帮我看看有哪些任务可以接管',
  ]) {
    assert.equal(intent(text), 'list', text);
    assert.equal(wantsTakeover(text), false);
  }
  for (const text of [
    '工作台有哪些任务',
    '我有哪些工作台任务？',
    '工作台上都有哪些任务',
    '请问我在电脑上创建的任务有哪些？',
    '查看工作台任务',
    '电脑上的任务',
    '工作台里的所有任务',
  ]) {
    assert.equal(intent(text), 'web', text);
    assert.equal(wantsTakeover(text), false);
  }
  assert.equal(intent('我的待办'), 'pending');
  assert.equal(intent('看一下当前有哪些子任务需要我处理'), 'pending');
  for (const text of [
    '帮我查找 A 型开发',
    '找一下今天在电脑上创建的所有任务',
    '接管工作台所有任务',
  ]) {
    assert.equal(intent(text), 'takeover ' + text);
    assert.equal(wantsTakeover(text), false);
  }
});

test('only task-like navigation consumes ordinary work messages', () => {
  for (const text of [
    '我的任务为什么失败了？',
    '请看看工作台有哪些任务不能启动',
    '任务列表里添加搜索框',
    '继续优化任务列表',
    '继续写代码',
    '继续整理计划',
    '继续执行第二步',
    '继续处理今天的任务',
    '切换到深色模式',
    '切换到 main 分支',
    '请切换至 /tmp/临时项目',
    '切换到 "~/workspace/project"',
    '帮我切换到工作目录 research',
    '请切换到 C:\\Work\\example',
    '帮我切换到 Codex',
  ])
    assert.equal(intent(text), undefined, text);
});

test('task switching language stays out of group and non-Feishu routing', () => {
  for (const text of ['我的任务', '切换到 A 型开发', '请切换至 /tmp/new', '继续 A 型开发'])
    assert.equal(intent(text, false), undefined);
  assert.equal(intent('接管 A 型开发', false), 'takeover 接管 A 型开发');
  assert.equal(wantsTakeover('请切换至 /tmp/new'), false);
});
test('a single exact name or a precise time and source can identify a task directly', async () => {
  const target = row('abcdef01-beef', 'A 型开发');
  for (const text of [
    '继续 A 型开发',
    '切换到Ａ型开发',
    '切回 A型开发',
    '请帮我接手电脑上创建的 A 型开发任务',
    '接管 abcdef01',
  ]) {
    assert.equal(intent(text), 'takeover ' + text);
    assert.equal(wantsTakeover(text), true, text);
    assert.deepEqual(await find(text, target), [target.key]);
    assert.equal(clearMatch(target, clues(text, now)), true);
  }
  const workbench = row('a', '订单接管');
  for (const text of [
    '接管订单接管',
    '接管刚才在电脑上创建的订单任务',
    '接管我在电脑上创建的订单任务',
    '接管刚刚在工作台创建的任务',
  ]) {
    assert.equal(wantsTakeover(text), true, text);
    assert.deepEqual(await find(text, workbench), ['a']);
    assert.equal(clearMatch(workbench, clues(text, now)), true);
  }
  const query = clues('接管刚才在电脑上创建的订单任务', now);
  assert.equal(clearMatch({ ...workbench, web: false }, query), false);
  assert.equal(clearMatch({ ...workbench, created: now - 60 * 60_000 }, query), false);
});

test('one loose match, a full directory or a draft is insufficient for direct takeover', async () => {
  const target = row('a', '订单系统', { objective: '核查重复扣款与退款进度' });
  assert.equal(clearMatch(target, clues('接管重复扣款的任务', now)), true);
  assert.equal(clearMatch(target, clues('接管订单', now)), false);
  const fuzzy = '接管退款扣款订单';
  assert.deepEqual(await find(fuzzy, target), ['a']);
  assert.equal(clearMatch(target, clues(fuzzy, now)), false);
  for (const text of [
    '接管',
    '接管工作台任务',
    '接管工作台所有任务',
    '接管今天工作台创建的全部任务',
    '接管订单系统并继续执行第二步',
    '接管订单系统，帮我整理清单',
  ]) {
    assert.equal(wantsTakeover(text), false, text);
    assert.equal(clearMatch(target, clues(text, now)), false, text);
  }
});

test('a spoken or written hierarchy selects only the requested visible parent and child', async () => {
  const pay = row('pay', '接口验证', { root: false, path: '研发 / 支付平台 / 接口验证' });
  const other = row('other', '接口验证', { root: false, path: '物流平台 / 接口验证' });
  const rows = [pay, other, row('parent', '支付平台')];
  assert.deepEqual(await find('接管接口验证', ...rows), ['pay', 'other']);
  for (const text of [
    '接管 支付平台下的接口验证',
    '接管 支付平台 / 接口验证',
    '接手支付平台下面的子任务「接口验证」',
  ]) {
    assert.equal(wantsTakeover(text), true);
    assert.deepEqual(await find(text, ...rows), ['pay']);
    assert.equal(clearMatch(pay, clues(text, now)), true);
    assert.equal(clearMatch(other, clues(text, now)), false);
  }
  assert.deepEqual(await find('接管 财务平台下的接口验证', ...rows), []);
  assert.deepEqual(await find('接管 支付平台下的接口验证', { ...pay, path: '接口验证' }), []);
});
