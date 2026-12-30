import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { taskCatalog } from '../src/core/task-catalog.js';
import type { Session } from '../src/core/types.js';
import { UsageLedger, type UsageRun } from '../src/core/usage-ledger.js';
import {
  computeSessionUsageDrilldown,
  computeUsageAnalytics,
  formatUsageAnalyticsCsv,
} from '../src/core/usage-analytics.js';
import { createDashboard } from '../src/web/server.js';
import { fixture, incoming } from './helpers.js';

const day = 86_400_000;
const now = Date.UTC(2026, 0, 10, 12);
const query = { range: 'all', now } as const;

function run(runId: string, overrides: Partial<UsageRun> = {}): UsageRun {
  return {
    runId,
    sessionId: 's',
    agent: 'codex',
    status: 'completed',
    kind: 'turn',
    startedAt: now,
    endedAt: now + 2000,
    actualModel: 'm1',
    partial: false,
    fresh: true,
    value: {
      inputTokens: 100,
      outputTokens: 20,
      cachedInputTokens: 60,
      cacheWriteInputTokens: 10,
      reasoningOutputTokens: 15,
    },
    ...overrides,
  };
}
function session(id: string, extra: Partial<Session> = {}): Session {
  return {
    id,
    title: id,
    agent: 'codex',
    workspace: '/dev/app',
    status: 'idle',
    route: incoming('').route,
    routeKey: id,
    createdAt: now,
    updatedAt: now,
    ...extra,
  } as Session;
}

test('ledger indexes start times, respects inclusive bounds, order and limits, and skips damaged snapshots', (t) => {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  const ledger = new UsageLedger(db);
  new UsageLedger(db);
  assert.ok(
    db
      .prepare("SELECT 1 FROM sqlite_master WHERE type='index' AND name='usage_runs_started_at'")
      .get(),
  );
  const insert = db.prepare('INSERT INTO usage_runs VALUES(?,?,?,?)');
  for (const r of [
    run('a'),
    run('z'),
    run('b', { startedAt: now - 1 }),
    run('c', { startedAt: now + 1, sessionId: 'other' }),
  ])
    insert.run(r.sessionId, r.runId, r.startedAt, JSON.stringify(r));
  insert.run('s', 'bad', now, '{');
  insert.run('s', 'missing', now, '{}');
  const ids = (runs: UsageRun[]) => runs.map((r) => r.runId);
  assert.deepEqual(ids(ledger.listByRange()), ['c', 'z', 'a', 'b']);
  assert.deepEqual(ids(ledger.listByRange({ since: now, until: now })), ['z', 'a']);
  assert.deepEqual(ids(ledger.listByRange({ limit: 1 })), ['c']);
  assert.deepEqual(ids(ledger.listBySession('s')), ['b', 'a', 'z']);
  assert.deepEqual(ids(ledger.listBySession('s', { since: now, until: now, limit: 2 })), [
    'a',
    'z',
  ]);
  assert.deepEqual(ledger.listBySession('s', { limit: 0 }), []);
});

test('summary sums per-run uncached input and authoritative totals, counts coverage independently of status', () => {
  const runs = [
    run('1'),
    run('2', {
      status: 'failed',
      partial: true,
      endedAt: now - 1,
      value: {
        inputTokens: 10,
        outputTokens: 5,
        cachedInputTokens: 10,
        cacheWriteInputTokens: 5,
        totalTokens: 30,
      },
    }),
    run('3', { status: 'interrupted', endedAt: undefined, partial: true, value: undefined }),
  ];
  const report = computeUsageAnalytics({ runs, query });
  assert.deepEqual(report.summary, {
    totalTokens: 150,
    inputTokens: 110,
    uncachedInputTokens: 30,
    cacheReadTokens: 70,
    cacheWriteTokens: 15,
    outputTokens: 25,
    reasoningTokens: 15,
    wastedTokens: 30,
    cacheHitRate: 70 / 110,
    reasoningRatio: 0.6,
    wasteRatio: 0.2,
    totalRuns: 3,
    completeRuns: 1,
    partialRuns: 2,
    failedRuns: 1,
    interruptedRuns: 1,
    avgTokensPerRun: 50,
    avgDurationMs: 2000 / 3,
    uniqueSessions: 1,
  });
  assert.equal(report.previousSummary, null);
  assert.equal(report.byAgent[0]!.models[0]!.shareOfAgent, 1);
  assert.equal(report.byWorkspace[0]!.sessions, 1);
  assert.equal(report.outlierRuns[0]!.runId, '1');
  assert.ok(
    Object.values(computeUsageAnalytics({ runs: [], query }).summary).every((n) => n === 0),
  );
  const zero = computeUsageAnalytics({ runs: [runs[2]!], query });
  assert.equal(zero.byAgent[0]!.share, 0);
  assert.equal(zero.byAgent[0]!.models[0]!.shareOfAgent, 0);
  assert.equal(zero.summary.wasteRatio, 0);
});

test('catalog root includes each descendant once, even if root runs are filtered out, and preserves orphan history', () => {
  const sessions = [
    session('root'),
    session('child', { parentSessionId: 'root' }),
    session('leaf', { parentSessionId: 'child' }),
  ];
  const catalog = taskCatalog(sessions, []);
  catalog[0]!.key = 'task:main';
  catalog[0]!.taskId = 'main';
  catalog[1]!.parentKey = 'task:main';
  const runs = [
    run('1', { sessionId: 'root', agent: 'claude' }),
    run('2', { sessionId: 'child' }),
    run('3', { sessionId: 'leaf' }),
    run('4', { sessionId: 'leaf' }),
    run('5', { sessionId: 'deleted' }),
  ];
  const report = computeUsageAnalytics({ runs, sessions, catalog, query });
  const [root, orphan] = report.rootTasks;
  assert.equal(root!.rootTaskId, 'main');
  assert.equal(root!.totalTokens, 480);
  assert.equal(root!.ownTokens, 120);
  assert.equal(root!.childrenTokens, 360);
  assert.deepEqual(
    root!.children.map((c) => c.sessionId),
    ['leaf', 'child'],
  );
  assert.equal(
    root!.ownTokens + root!.children.reduce((n, c) => n + c.totalTokens, 0),
    root!.totalTokens,
  );
  assert.equal(orphan!.rootSessionId, 'deleted');
  assert.equal(orphan!.orphaned, true);
  assert.equal(report.topSessions[0]!.parentTitle, 'child');
  const childOnly = computeUsageAnalytics({
    runs,
    sessions,
    catalog,
    query: { ...query, agent: 'codex' },
  });
  assert.equal(childOnly.rootTasks[0]!.ownTokens, 0);
  assert.equal(childOnly.rootTasks[0]!.totalTokens, 360);
});

test('both periods use the same filters, stable options and non-overlapping UTC buckets', () => {
  const sessions = [session('s'), session('b', { workspace: '/dev/other' })];
  const runs = [
    run('now'),
    run('earlier', { startedAt: now - 3600000 }),
    run('start', { startedAt: now - day }),
    run('other', { agent: 'claude', sessionId: 'b', actualModel: 'm2' }),
    run('failed', { status: 'failed' }),
    run('old', { startedAt: now - day - 1, actualModel: 'hidden' }),
  ];
  const previousRuns = [
    run('before', { startedAt: now - day - 1 }),
    run('wrong model', { startedAt: now - day - 1, actualModel: 'm2' }),
    run('wrong workspace', { startedAt: now - day - 1, sessionId: 'b' }),
    run('wrong status', { startedAt: now - day - 1, status: 'interrupted' }),
    run('wrong agent', { startedAt: now - day - 1, agent: 'claude' }),
    run('overlap', { startedAt: now - day }),
  ];
  const hourly = computeUsageAnalytics({
    runs,
    previousRuns,
    sessions,
    query: {
      range: '24h',
      now,
      agent: 'codex',
      workspace: '/dev/app',
      model: 'm1',
      status: 'completed',
    },
  });
  assert.equal(hourly.summary.totalTokens, 360);
  assert.equal(hourly.previousSummary!.totalTokens, 120);
  assert.deepEqual(hourly.filters.availableAgents, ['claude', 'codex']);
  assert.deepEqual(hourly.filters.availableModels, ['m1', 'm2']);
  assert.deepEqual(
    hourly.filters.availableWorkspaces.map((w) => w.name),
    ['app', 'other'],
  );
  assert.deepEqual(
    hourly.timeSeries.map((b) => b.bucket),
    ['2026-01-09 12:00', '2026-01-10 11:00', '2026-01-10 12:00'],
  );
  const daily = computeUsageAnalytics({
    runs,
    query: { range: '7d', now, groupBy: 'day', status: 'wasted' },
  });
  assert.deepEqual(
    daily.timeSeries.map((b) => [b.bucket, b.byAgent]),
    [['2026-01-10', { codex: 120 }]],
  );
});

test('workflow signals point to sessions and compare qualifying agents with concrete metrics', () => {
  const sessions = [session('s'), session('b', { agent: 'claude' })];
  const runs = Array.from({ length: 8 }, (_, i) =>
    run(
      String(i),
      i < 5
        ? {
            startedAt: now - i,
            status: i === 0 ? 'failed' : 'completed',
            value: {
              inputTokens: 500000,
              cachedInputTokens: 100000,
              outputTokens: 2000,
              reasoningOutputTokens: 1300,
            },
          }
        : { agent: 'claude', sessionId: 'b' },
    ),
  );
  const { insights } = computeUsageAnalytics({ runs, sessions, query });
  assert.deepEqual(
    [...new Set(insights.map((i) => i.type))],
    ['waste', 'context_bloat', 'low_cache', 'reasoning', 'agent_compare'],
  );
  assert.ok(insights.length <= 8);
  assert.equal(insights[0]!.sessionId, 's');
  assert.equal(insights[0]!.metrics.wastedTokens, 502000);
  assert.equal(insights.find((i) => i.type === 'low_cache')!.metrics.cacheHitRate, 0.2);
  assert.match(insights.find((i) => i.type === 'reasoning')!.message, /low.*medium/);
  const comparison = insights.at(-1)!;
  assert.equal(comparison.workspace, '/dev/app');
  assert.deepEqual(
    comparison.comparison!.map((a) => [a.agent, a.avgTokensPerRun, a.cacheHitRate]),
    [
      ['codex', 502000, 0.2],
      ['claude', 120, 0.6],
    ],
  );
  const growth = [300000, 150000, 150000, 150000].map((inputTokens, i) =>
    run(String(i), { startedAt: now - i, value: { inputTokens, outputTokens: 1 } }),
  );
  assert.equal(computeUsageAnalytics({ runs: growth, query }).insights[0]!.type, 'context_bloat');
  growth[1]!.kind = 'compact';
  assert.deepEqual(computeUsageAnalytics({ runs: growth, query }).insights, []);
});

test('session drilldown preserves relay stage order and chronological normalized runs', () => {
  const runs = [
    run('second', { stageId: 'b', agent: 'claude' }),
    run('first', { stageId: 'a', startedAt: now - 1 }),
    run('skip', { sessionId: 'other' }),
  ];
  const stages = runs.slice(0, 2).map((r, i) => ({
    id: r.stageId!,
    agent: r.agent,
    sessionId: 's',
    ordinal: 2 - i,
    workspace: '/dev/app',
    createdAt: now,
    state: 'ended' as const,
    reason: 'relay' as const,
  }));
  const result = computeSessionUsageDrilldown({
    sessionId: 's',
    runs,
    session: session('s'),
    stages,
  });
  assert.deepEqual(
    result.byStage.map((s) => [s.ordinal, s.agent, s.totalTokens]),
    [
      [1, 'codex', 120],
      [2, 'claude', 120],
    ],
  );
  assert.deepEqual(
    result.runs.map((r) => [r.runId, r.uncachedInputTokens]),
    [
      ['first', 30],
      ['second', 30],
    ],
  );
  assert.equal(result.summary.totalTokens, 240);
  assert.equal(result.orphaned, false);
});

test('CSV quotes multiline cells, protects formula prefixes and keeps filtered labels past rank 50', () => {
  const titles = ['=SUM(A1)', '+cmd', '-1', '@evil', '\tcmd', '\rcmd', 'hello,"world"\nnext'];
  const sessions = Array.from({ length: 57 }, (_, i) =>
    session('s' + i, { title: titles[i - 50] ?? 'plain' }),
  );
  const runs = sessions.map((s) => run(s.id, { sessionId: s.id }));
  runs.push(run('skip', { actualModel: 'excluded' }));
  const report = computeUsageAnalytics({ runs, query: { ...query, model: 'm1' }, sessions });
  assert.equal(report.topSessions.length, 50);
  assert.equal(report.rootTasks.length, 50);
  assert.equal(report.outlierRuns.length, 20);
  const csv = formatUsageAnalyticsCsv(report, runs);
  assert.ok(csv.startsWith('\uFEFFstartedAt,sessionId,taskId,title,workspace'));
  for (const title of titles.slice(0, 6)) assert.ok(csv.includes("'" + title));
  assert.ok(csv.includes('"hello,""world""\nnext"'));
  assert.ok(!csv.includes('excluded'));
});

test('authenticated analytics validates queries, caches by revision and exports filtered reports', async (t) => {
  const f = fixture();
  const server = createDashboard(f.manager, 'token');
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await f.cleanup();
  });
  const base =
    'http://127.0.0.1:' + (server.address() as AddressInfo).port + '/api/analytics/usage';
  const get = (suffix: string) =>
    fetch(base + suffix, { headers: { Authorization: 'Bearer token' } });
  const s = f.store.create(incoming('').route, 'codex', f.dir);
  const other = f.store.create(incoming('').route, 'claude', f.dir);
  function record(target: Session, id: string) {
    f.store.usage.begin(target, id, 'turn');
    f.store.usage.record(
      target,
      {
        source: target.agent,
        totalScope: 'query',
        complete: true,
        total: { inputTokens: 100, outputTokens: 20 },
        actualModel: 'run-model',
      },
      id,
    );
    f.store.usage.finish(target, id, 'completed');
  }
  record(s, 'first');
  record(other, 'other');
  record(session('deleted'), 'orphan');
  f.store.save(s);
  f.store.save(other);
  assert.equal((await fetch(base)).status, 401);
  for (const suffix of [
    '?range=2h',
    '?status=failed',
    '?since=3&until=1',
    '?since=',
    '?until=1.5',
    '?agent=who',
    '?groupBy=week',
    '?extra=x',
    '?model=a&model=b',
    '/export?format=xml',
    '/sessions/a%2Fb',
  ])
    assert.equal((await get(suffix)).status, 400, suffix);
  let clock = Date.now();
  t.mock.method(Date, 'now', () => clock);
  const list = t.mock.method(f.store.usage, 'listByRange');
  const suffix = '?range=7d&agent=codex';
  const response = await get(suffix);
  assert.equal(response.status, 200);
  const report = await response.json();
  assert.equal(report.summary.totalTokens, 240);
  assert.deepEqual(report.filters.availableAgents, ['claude', 'codex']);
  assert.deepEqual(await (await get(suffix)).json(), report);
  assert.equal(list.mock.callCount(), 2);
  record(s, 'second');
  f.store.save(s);
  assert.equal((await (await get(suffix)).json()).summary.totalTokens, 360);
  assert.equal(list.mock.callCount(), 4);
  clock += 14999;
  await (await get(suffix)).json();
  assert.equal(list.mock.callCount(), 4);
  clock++;
  await (await get(suffix)).json();
  assert.equal(list.mock.callCount(), 6);
  for (let i = 0; i < 16; i++) await (await get('?range=all&model=m' + i)).json();
  await (await get(suffix)).json();
  assert.equal(list.mock.callCount(), 24, 'oldest query evicted after 16 distinct requests');
  const drilldown = await get('/sessions/' + s.id);
  assert.equal(drilldown.status, 200);
  assert.equal((await drilldown.json()).summary.totalRuns, 2);
  assert.equal((await (await get('/sessions/deleted')).json()).orphaned, true);
  assert.equal((await get('/sessions/missing')).status, 404);
  const csv = await get('/export?format=csv&agent=claude');
  assert.equal(csv.status, 200);
  assert.equal(csv.headers.get('content-type'), 'text/csv; charset=utf-8');
  assert.equal(
    csv.headers.get('content-disposition'),
    'attachment; filename="tab-ai-token-usage-7d.csv"',
  );
  const text = Buffer.from(await csv.arrayBuffer()).toString();
  assert.ok(text.startsWith('\uFEFFstartedAt,'));
  assert.ok(text.includes(',claude,run-model,'));
  assert.ok(!text.includes(',codex,'));
  const json = await get('/export?format=json&range=all');
  assert.equal(json.status, 200);
  assert.equal(json.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(
    json.headers.get('content-disposition'),
    'attachment; filename="tab-ai-token-usage-all.json"',
  );
  assert.equal((await json.json()).summary.totalTokens, 480);
});
