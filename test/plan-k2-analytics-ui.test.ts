import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { test, type TestContext } from 'node:test';
import type { Session } from '../src/core/types.js';
import type { UsageRun } from '../src/core/usage-ledger.js';
import {
  computeUsageAnalytics,
  computeSessionUsageDrilldown,
} from '../src/core/usage-analytics.js';
import { dashboardView } from '../src/web/public/dashboard.js';
import {
  formatTokens,
  formatFullTokens,
  formatDuration,
  formatPercent,
  formatDelta,
  buildTrendChartModel,
  buildAnalyticsQueryString,
  sortSessionRows,
  createUsageAnalytics,
} from '../src/web/public/usage-analytics.js';
import { createDashboard } from '../src/web/server.js';
import {
  composerOpsControlIds,
  scriptsControlIds,
  analyticsControlIds,
  doc,
  node,
} from './dashboard-dom.js';
import { fixture } from './helpers.js';

test('compact and exact units, ratios, duration and previous-period changes', () => {
  assert.deepEqual([0, 842, 12400, 3560000, 1200000000].map(formatTokens), [
    '0',
    '842',
    '12.4K',
    '3.56M',
    '1.20B',
  ]);
  assert.equal(formatFullTokens(1234567), '1,234,567');
  assert.equal(formatPercent(0.954), '95.4%');
  assert.deepEqual(formatDelta(13, 11), { text: '+18.2%', tone: 'up' });
  assert.deepEqual(formatDelta(88, 100), { text: '-12.0%', tone: 'down' });
  assert.deepEqual(formatDelta(1, 0), { text: '—', tone: 'flat' });
  assert.deepEqual([850, 12400, 195000].map(formatDuration), ['850 ms', '12.4s', '3m 15s']);
});

const attack = '<img src=x onerror=alert(1)>';
const sessions = [
  { id: 'parent', title: '主任务', workspace: '/dev/app' },
  { id: 'child', title: attack, parentSessionId: 'parent', workspace: '/dev/app' },
] as Session[];
const runs: UsageRun[] = ['parent', 'child', 'missing'].map((sessionId, i) => ({
  sessionId,
  agent: i === 1 ? 'claude' : 'codex',
  actualModel: 'test-model',
  runId: 'turn' + i,
  startedAt: 1000 + i,
  endedAt: 3000 + i,
  status: i === 1 ? 'failed' : 'completed',
  partial: i === 1,
  fresh: true,
  kind: i === 1 ? 'compact' : 'turn',
  value: {
    inputTokens: 100 * (i + 1),
    cachedInputTokens: 50,
    cacheWriteInputTokens: 10,
    outputTokens: 20,
  },
}));
const query = { range: '7d' as const, now: 5000 };
const report = computeUsageAnalytics({ query, sessions, runs });
const detail = computeSessionUsageDrilldown({ sessionId: 'child', session: sessions[1], runs });

test('SVG geometry stacks real per-agent usage for each metric and handles empty and zero buckets', () => {
  for (const [metric, expected] of Object.entries({
    totalTokens: [440, 220],
    uncachedInputTokens: [280, 140],
    outputTokens: [40, 20],
    wastedTokens: [220],
    runs: [2, 1],
  })) {
    const model = buildTrendChartModel(report.timeSeries, metric, report.byAgent);
    assert.deepEqual(model.agentOrder, ['codex', 'claude']);
    const bar = model.bars[0]!;
    assert.deepEqual(
      bar.segments.map((s) => s.value),
      expected,
    );
    assert.equal(
      model.maxValue,
      expected.reduce((a, b) => a + b),
    );
    assert.ok(bar.width > 0 && bar.x > 0 && bar.x + bar.width < model.width);
    for (const s of bar.segments) assert.ok(s.y >= 0 && s.height > 0);
    assert.ok(model.yTicks.at(-1)!.value >= model.maxValue);
  }
  assert.equal(report.byAgent[0]!.models[0]!.avgDurationMs, 2000);
  const old = buildTrendChartModel(
    [
      { byAgent: { claude: 8 }, outputTokens: 3 },
      { byAgent: { codex: 1 }, outputTokens: 1 },
    ],
    'outputTokens',
  );
  assert.deepEqual(
    old.bars.map((b) => b.value),
    [3, 1],
  );
  assert.ok(old.bars[0]!.x < old.bars[1]!.x);
  const zero = buildTrendChartModel([{ byAgent: { codex: 0 } }]);
  assert.equal(zero.maxValue, 0);
  assert.deepEqual(zero.bars[0]!.segments, []);
  assert.ok(zero.yTicks.every((t) => Number.isFinite(t.y)));
  assert.deepEqual(buildTrendChartModel([]).bars, []);
});

test('dashboard routing, query encoding and stable non-mutating session sort', () => {
  assert.equal(dashboardView('/analytics', new URLSearchParams()), 'analytics');
  assert.equal(dashboardView('/analytics', new URLSearchParams('view=tasks')), 'tasks');
  assert.equal(dashboardView('/work', new URLSearchParams('view=analytics')), 'analytics');
  assert.equal(dashboardView('/work', new URLSearchParams()), 'tasks');
  assert.equal(
    buildAnalyticsQueryString({ range: 'all', agent: '', model: '', workspace: '', status: 'all' }),
    'range=all',
  );
  const filters = {
    range: '24h',
    agent: 'codex',
    model: 'a+b',
    workspace: '/path with &',
    status: 'wasted',
  };
  assert.deepEqual(
    Object.fromEntries(new URLSearchParams(buildAnalyticsQueryString(filters))),
    filters,
  );
  for (const key of [
    'totalTokens',
    'uncachedInputTokens',
    'outputTokens',
    'wastedTokens',
    'cacheHitRate',
    'runs',
    'avgTokensPerRun',
  ]) {
    const data = ['b', 'c', 'a'].map((sessionId) => ({
      sessionId,
      [key]: sessionId === 'c' ? 2 : 1,
    }));
    const order = (dir: string) =>
      sortSessionRows(data, key, dir)
        .map((r) => r.sessionId)
        .join('');
    assert.equal(order('asc'), 'abc');
    assert.equal(order('desc'), 'cab');
    assert.equal(data[0]!.sessionId, 'b');
  }
});

function uiFixture(t: TestContext, api: (...args: any[]) => unknown) {
  function create(tag: string) {
    return Object.assign(node(tag), {
      value: '',
      disabled: false,
      style: {},
      onchange: () => {},
      showModal() {
        this.open = true;
      },
      close() {
        this.open = false;
      },
    });
  }
  const ids = new Map(analyticsControlIds.map((id) => [id, create(id)]));
  const get = (id: string) => ids.get('analytics-' + id)!;
  get('range').value = '7d';
  get('trend-metric').value = 'totalTokens';
  get('status').value = 'all';
  const tabs = ['rootTasks', 'topSessions', 'byWorkspace', 'outlierRuns'].map((rank) => {
    const tab = node('button');
    tab.dataset.rank = rank;
    get('rank-tabs').append(tab);
    return tab;
  });
  const document = {
    ...doc,
    createElement: create,
    getElementById: (id: string) => ids.get(id),
    createElementNS: (namespace: string, tag: string) => {
      assert.equal(namespace, 'http://www.w3.org/2000/svg');
      return create(tag);
    },
  };
  Object.assign(globalThis, { document });
  t.after(() => {
    Reflect.deleteProperty(globalThis, 'document');
  });
  const openSession = t.mock.fn(),
    showError = t.mock.fn(),
    triggerBlobDownload = t.mock.fn();
  const apiBlob = t.mock.fn(async (_path: string) => new Blob(['usage']));
  const ui = createUsageAnalytics({ api, apiBlob, openSession, showError, triggerBlobDownload });
  const find = (id: string, label: string) => {
    const result = get(id)
      .all()
      .find((n) => n.tag === 'button' && n.textContent.includes(label));
    assert.ok(result, label);
    return result;
  };
  t.after(() => assert.equal(showError.mock.callCount(), 0));
  return { ui, get, find, tabs, openSession, triggerBlobDownload, apiBlob };
}

test('real K1 report renders safe text, SVG, agent models, task tree, rankings and session details', async (t) => {
  const api = t.mock.fn(async (path: string) => (path.includes('/sessions/') ? detail : report));
  const { ui, get, find, tabs, openSession, apiBlob, triggerBlobDownload } = uiFixture(t, api);
  assert.equal(api.mock.callCount(), 0);
  await ui.activate();
  await ui.activate();
  assert.equal(api.mock.callCount(), 1);
  assert.equal(get('kpis').children.length, 6);
  assert.match(get('kpis').textContent, /660/);
  assert.match(get('status-bar').textContent, /1 轮数据不完整/);
  assert.ok(get('insights').textContent.includes(attack));
  assert.equal(
    get('trend-chart')
      .all()
      .filter((e) => e.tag === 'rect').length,
    2,
  );
  get('trend-metric').value = 'wastedTokens';
  get('trend-metric').onchange();
  assert.equal(
    get('trend-chart')
      .all()
      .filter((e) => e.tag === 'rect').length,
    1,
  );
  assert.equal(api.mock.callCount(), 1);
  find('agent-table', 'claude').onclick!();
  assert.ok(
    get('agent-table')
      .all()
      .some((e) => e.tag === 'tr' && !e.hidden && e.textContent.includes('test-model')),
  );
  const child = get('rank-body')
    .all()
    .find((n) => n.tag === 'tr' && n.textContent.includes(attack))!;
  assert.ok(child.hidden);
  find('rank-body', '1 个子任务').onclick!();
  assert.equal(child.hidden, false);
  assert.match(child.textContent, /64.7%/);
  await find('rank-body', attack).onclick!();
  assert.equal(api.mock.calls.at(-1)!.arguments[0], '/analytics/usage/sessions/child?range=7d');
  assert.ok(get('drilldown').open);
  assert.ok(get('drilldown-title').textContent.includes(attack));
  assert.match(get('drilldown-body').textContent, /接力阶段.*claude.*压缩/s);
  assert.ok(
    get('drilldown-body')
      .all()
      .some((e) => e.tag === 'rect'),
  );
  get('drilldown-open').onclick!();
  assert.deepEqual(openSession.mock.calls[0]!.arguments, ['child', undefined]);
  assert.equal(get('drilldown').open, false);
  tabs[1]!.onclick!();
  assert.ok(
    get('rank-body')
      .all()
      .some((e) => e.tag === 'button' && e.disabled),
  );
  find('rank-body', '总 Token').onclick!();
  assert.match(
    get('rank-body')
      .all()
      .filter((e) => e.tag === 'tr')[1]!.textContent,
    /主任务/,
  );
  tabs[3]!.onclick!();
  assert.ok(get('rank-body').textContent.includes(attack));
  tabs[2]!.onclick!();
  await find('rank-body', 'app').onclick!();
  assert.equal(
    api.mock.calls.at(-1)!.arguments[0],
    '/analytics/usage?range=7d&workspace=%2Fdev%2Fapp',
  );
  for (const format of ['csv', 'json']) {
    await get('export-' + format).onclick!();
    assert.equal(
      apiBlob.mock.calls.at(-1)!.arguments[0],
      '/analytics/usage/export?format=' + format + '&range=7d&workspace=%2Fdev%2Fapp',
    );
    assert.equal(
      triggerBlobDownload.mock.calls.at(-1)!.arguments[1],
      'tab-ai-token-usage-7d.' + format,
    );
  }
  for (const id of analyticsControlIds)
    assert.ok(
      !get(id.slice(10))
        .all()
        .some((e) => e.tag === 'img'),
    );
});

test('filter changes and leaving abort stale report and drawer responses', async (t) => {
  const pending = Array.from({ length: 4 }, () => Promise.withResolvers<unknown>());
  const signals: AbortSignal[] = [];
  const { ui, get, find } = uiFixture(t, (_path, _data, signal) => {
    signals.push(signal);
    return pending[signals.length - 1]!.promise;
  });
  const first = ui.activate();
  get('agent').value = 'codex';
  const second = get('agent').onchange();
  assert.ok(signals[0]!.aborted);
  pending[1]!.resolve(report);
  await second;
  pending[0]!.resolve(computeUsageAnalytics({ runs: [], query }));
  await first;
  assert.match(get('kpis').textContent, /660/);
  const drawer = find('insights', '定位会话').onclick!();
  ui.deactivate();
  assert.ok(signals[2]!.aborted);
  pending[2]!.resolve(detail);
  await drawer;
  assert.equal(get('drilldown-body').textContent, '');
  pending[3]!.resolve(computeUsageAnalytics({ runs: [], query }));
  await ui.activate();
  assert.match(get('insights').textContent, /未发现明显/);
  assert.equal(get('agent').value, 'codex');
});

const src = 'src/web/public',
  dist = 'dist/web/public';
test('all 378 existing IDs remain, analytics IDs are unique and the controller never parses HTML', () => {
  const html = readFileSync(src + '/index.html', 'utf8');
  const ids = [...html.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]!);
  const prior = new Set(ids);
  assert.equal(ids.length, prior.size);
  for (const id of [...analyticsControlIds, ...composerOpsControlIds, ...scriptsControlIds])
    assert.ok(prior.delete(id), id);
  assert.equal(prior.size, 378);
  assert.equal(
    createHash('sha256')
      .update([...prior].sort().join('\n') + '\n')
      .digest('hex'),
    '5ad49fe5c43ec86fa4b04e89b87a24bc817d166ea841e432cbcc4ce61e0a435d',
  );
  assert.doesNotMatch(
    readFileSync(src + '/usage-analytics.js', 'utf8'),
    /innerHTML|outerHTML|insertAdjacentHTML/,
  );
});

test('dashboard serves the analytics entry and both assets', async (t) => {
  const f = fixture();
  const server = createDashboard(f.manager, 'token');
  t.after(async () => {
    server.close();
    await f.cleanup();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = 'http://127.0.0.1:' + (server.address() as AddressInfo).port;
  for (const path of ['analytics', 'usage-analytics.js', 'usage-analytics.css']) {
    const res = await fetch(base + '/' + path);
    assert.equal(res.status, 200);
    assert.deepEqual(
      Buffer.from(await res.arrayBuffer()),
      readFileSync(src + '/' + (path === 'analytics' ? 'index.html' : path)),
    );
  }
});
test('built public files match the complete source tree', { skip: !existsSync(dist) }, () => {
  const entries = readdirSync(src, { recursive: true, withFileTypes: true });
  assert.deepEqual(
    readdirSync(dist, { recursive: true }).sort(),
    readdirSync(src, { recursive: true }).sort(),
  );
  for (const entry of entries.filter((e) => e.isFile())) {
    const path = entry.parentPath.slice(src.length) + '/' + entry.name;
    assert.deepEqual(readFileSync(src + path), readFileSync(dist + path), path);
  }
});
