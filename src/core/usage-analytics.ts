import type { AgentStage } from './agent-stages.js';
import type { TaskCatalogEntry } from './task-catalog.js';
import type { Session } from './types.js';
import type { UsageRun } from './usage-ledger.js';

export type AnalyticsRange = '24h' | '7d' | '30d' | 'all';
export type AnalyticsStatusFilter = 'all' | 'completed' | 'wasted';
export type AnalyticsGroupBy = 'auto' | 'hour' | 'day';
export interface UsageAnalyticsQuery {
  range: AnalyticsRange;
  since?: number;
  until?: number;
  agent?: string;
  model?: string;
  workspace?: string;
  status?: AnalyticsStatusFilter;
  groupBy?: AnalyticsGroupBy;
  now?: number;
}

const hour = 3_600_000;
const day = 24 * hour;
const durations = { '24h': day, '7d': 7 * day, '30d': 30 * day };

export function analyticsWindow(query: UsageAnalyticsQuery) {
  const { range } = query;
  const until = query.until ?? query.now ?? Date.now();
  const since = query.since ?? (range === 'all' ? 0 : until - durations[range]);
  const groupBy =
    query.groupBy && query.groupBy !== 'auto' ? query.groupBy : range === '24h' ? 'hour' : 'day';
  // SQLite bounds are inclusive. Adjacent windows never share the boundary run.
  const previous =
    range === 'all' ? null : { since: since - (until - since + 1), until: since - 1 };
  return { window: { range, since, until, groupBy } as const, previous };
}

const ratio = (n: number, d: number) => (d ? n / d : 0);
const byTokens = (a: { totalTokens: number }, b: { totalTokens: number }) =>
  b.totalTokens - a.totalTokens;
const modelOf = (run: UsageRun) => run.actualModel || 'unknown';
const isWasted = (run: UsageRun) => run.status === 'failed' || run.status === 'interrupted';

function normalize(run: UsageRun) {
  const { runId, sessionId, stageId, agent, kind, status, startedAt, endedAt, partial, value } =
    run;
  const inputTokens = value?.inputTokens ?? 0;
  const outputTokens = value?.outputTokens ?? 0;
  const cacheReadTokens = value?.cachedInputTokens ?? 0;
  const cacheWriteTokens = value?.cacheWriteInputTokens ?? 0;
  const totalTokens = value?.totalTokens ?? inputTokens + outputTokens;
  return {
    runId,
    sessionId,
    stageId,
    agent,
    model: modelOf(run),
    kind,
    status,
    startedAt,
    partial,
    durationMs: endedAt && endedAt >= startedAt ? endedAt - startedAt : 0,
    totalTokens,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    uncachedInputTokens: Math.max(0, inputTokens - cacheReadTokens - cacheWriteTokens),
    reasoningTokens: value?.reasoningOutputTokens ?? 0,
    wastedTokens: isWasted(run) ? totalTokens : 0,
    cacheHitRate: ratio(cacheReadTokens, inputTokens),
  };
}
export type AnalyticsRun = ReturnType<typeof normalize>;

function summarize(rows: readonly AnalyticsRun[]) {
  const counts = {
    totalTokens: 0,
    inputTokens: 0,
    uncachedInputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    outputTokens: 0,
    reasoningTokens: 0,
    wastedTokens: 0,
    totalRuns: rows.length,
    completeRuns: 0,
    partialRuns: 0,
    failedRuns: 0,
    interruptedRuns: 0,
  };
  const sessions = new Set<string>();
  let duration = 0;
  for (const r of rows) {
    counts.totalTokens += r.totalTokens;
    counts.inputTokens += r.inputTokens;
    counts.uncachedInputTokens += r.uncachedInputTokens;
    counts.cacheReadTokens += r.cacheReadTokens;
    counts.cacheWriteTokens += r.cacheWriteTokens;
    counts.outputTokens += r.outputTokens;
    counts.reasoningTokens += r.reasoningTokens;
    counts.wastedTokens += r.wastedTokens;
    counts[r.partial ? 'partialRuns' : 'completeRuns']++;
    if (r.status === 'failed') counts.failedRuns++;
    if (r.status === 'interrupted') counts.interruptedRuns++;
    duration += r.durationMs;
    sessions.add(r.sessionId);
  }
  return {
    ...counts,
    cacheHitRate: ratio(counts.cacheReadTokens, counts.inputTokens),
    reasoningRatio: ratio(counts.reasoningTokens, counts.outputTokens),
    wasteRatio: ratio(counts.wastedTokens, counts.totalTokens),
    avgTokensPerRun: ratio(counts.totalTokens, rows.length),
    avgDurationMs: ratio(duration, rows.length),
    uniqueSessions: sessions.size,
  };
}
export type UsageAnalyticsSummary = ReturnType<typeof summarize>;

function volume(s: UsageAnalyticsSummary) {
  const { totalTokens, uncachedInputTokens, cacheReadTokens, outputTokens } = s;
  return { totalTokens, uncachedInputTokens, cacheReadTokens, outputTokens, runs: s.totalRuns };
}
function efficiency(s: UsageAnalyticsSummary) {
  const {
    inputTokens,
    cacheWriteTokens,
    reasoningTokens,
    wastedTokens,
    cacheHitRate,
    reasoningRatio,
    avgTokensPerRun,
    avgDurationMs,
  } = s;
  return {
    ...volume(s),
    inputTokens,
    cacheWriteTokens,
    reasoningTokens,
    wastedTokens,
    cacheHitRate,
    reasoningRatio,
    avgTokensPerRun,
    avgDurationMs,
  };
}
function groups<T, K>(items: readonly T[], key: (item: T) => K) {
  const result = new Map<K, T[]>();
  for (const item of items) {
    const k = key(item);
    const bucket = result.get(k);
    if (bucket) bucket.push(item);
    else result.set(k, [item]);
  }
  return [...result];
}
const distinct = (values: string[]) => [...new Set(values)].sort();
const workspaceName = (path: string) => path.split(/[\\/]/).filter(Boolean).at(-1) ?? path;

function identity(sessionId: string, session?: Session, entry?: TaskCatalogEntry) {
  const taskId = entry?.taskId ?? session?.taskId;
  const shortId = (taskId ?? sessionId).slice(0, 8);
  return {
    sessionId,
    taskId,
    shortId,
    title: entry?.title || session?.title || shortId,
    workspace: session?.workspace ?? entry?.workspace ?? 'unknown',
    status: session?.status ?? entry?.executionState ?? 'unknown',
    orphaned: !session && !entry,
  };
}
type Identity = ReturnType<typeof identity>;

export interface UsageAnalyticsInput {
  runs: readonly UsageRun[];
  previousRuns?: readonly UsageRun[];
  sessions?: readonly Session[];
  catalog?: readonly TaskCatalogEntry[];
  stages?: readonly AgentStage[];
  query: UsageAnalyticsQuery;
}

function taskIndex({ sessions = [], catalog = [], stages = [] }: UsageAnalyticsInput) {
  const live = new Map(sessions.map((s) => [s.id, s]));
  const byKey = new Map(catalog.map((e) => [e.key, e]));
  const bySession = new Map(catalog.filter((e) => e.sessionId).map((e) => [e.sessionId!, e]));
  const historical = new Map(stages.map((s) => [s.sessionId, s.workspace]));
  const labels = new Map<string, Identity>();
  function label(id: string) {
    let value = labels.get(id);
    if (!value) {
      value = identity(id, live.get(id), bySession.get(id));
      if (value.orphaned) value.workspace = historical.get(id) ?? value.workspace;
      labels.set(id, value);
    }
    return value;
  }
  function node(id: string) {
    const entry = bySession.get(id);
    const s = live.get(id);
    const parentId = s?.parentSessionId ?? s?.topicParentId;
    return {
      ...label(id),
      key: entry?.key ?? (s?.taskId ? 'task:' + s.taskId : 'session:' + id),
      parentKey: entry
        ? entry.parentKey
        : parentId
          ? (bySession.get(parentId)?.key ?? 'session:' + parentId)
          : undefined,
    };
  }
  const nodes = new Map(
    sessions.map((s) => {
      const n = node(s.id);
      return [n.key, n];
    }),
  );
  function lookup(key: string) {
    const entry = byKey.get(key);
    if (!entry) return nodes.get(key);
    if (entry.sessionId) return node(entry.sessionId);
    // Scheduled ancestors may not yet have an execution session.
    return {
      ...identity('', undefined, entry),
      key,
      parentKey: entry.parentKey,
      sessionId: undefined,
    };
  }
  function tree(id: string) {
    const own = node(id);
    const parent = own.parentKey ? lookup(own.parentKey) : undefined;
    const seen = new Set<string>();
    let root: ReturnType<typeof lookup> = own;
    while (root.parentKey) {
      if (seen.has(root.key)) {
        root = own;
        break;
      }
      seen.add(root.key);
      const next = lookup(root.parentKey);
      if (!next) break;
      root = next;
    }
    return { own, parentTitle: parent?.title, root };
  }
  return { label, labels, tree };
}
type TaskIndex = ReturnType<typeof taskIndex>;

function matches(run: UsageRun, workspace: string, q: UsageAnalyticsQuery) {
  return (
    (!q.agent || run.agent === q.agent) &&
    (!q.model || modelOf(run) === q.model) &&
    (!q.workspace || workspace === q.workspace) &&
    (q.status === 'completed' ? run.status === 'completed' : q.status !== 'wasted' || isWasted(run))
  );
}
function within(r: UsageRun, bounds: { since: number; until: number }) {
  return r.startedAt >= bounds.since && r.startedAt <= bounds.until;
}

function series(rows: AnalyticsRun[], interval: number) {
  return groups(rows, (r) => Math.floor(r.startedAt / interval) * interval)
    .sort(([a], [b]) => a - b)
    .map(([timestamp, items]) => {
      const iso = new Date(timestamp).toISOString();
      const bucket =
        interval === hour ? iso.slice(0, 13).replace('T', ' ') + ':00' : iso.slice(0, 10);
      const s = summarize(items);
      // Keep the original total-token map for clients that only need totals.
      const buckets = groups(items, (r) => r.agent).map(([agent, runs]) => ({
        agent,
        stats: summarize(runs),
      }));
      return {
        bucket,
        timestamp,
        label: bucket,
        ...volume(s),
        reasoningTokens: s.reasoningTokens,
        wastedTokens: s.wastedTokens,
        byAgent: Object.fromEntries(buckets.map(({ agent, stats }) => [agent, stats.totalTokens])),
        agentMetrics: Object.fromEntries(
          buckets.map(({ agent, stats }) => [
            agent,
            {
              uncachedInputTokens: stats.uncachedInputTokens,
              outputTokens: stats.outputTokens,
              wastedTokens: stats.wastedTokens,
              runs: stats.totalRuns,
            },
          ]),
        ),
      };
    });
}

function agents(rows: AnalyticsRun[], total: number) {
  return groups(rows, (r) => r.agent)
    .map(([agent, items]) => {
      const s = summarize(items);
      const models = groups(items, (r) => r.model)
        .map(([model, runs]) => {
          const m = summarize(runs);
          return {
            model,
            ...volume(m),
            shareOfAgent: ratio(m.totalTokens, s.totalTokens),
            reasoningTokens: m.reasoningTokens,
            cacheHitRate: m.cacheHitRate,
            avgTokensPerRun: m.avgTokensPerRun,
            avgDurationMs: m.avgDurationMs,
          };
        })
        .sort(byTokens);
      return {
        agent,
        ...efficiency(s),
        share: ratio(s.totalTokens, total),
        failedRuns: s.failedRuns,
        interruptedRuns: s.interruptedRuns,
        models,
      };
    })
    .sort(byTokens);
}

function workspaces(rows: AnalyticsRun[], total: number, index: TaskIndex) {
  return groups(rows, (r) => index.label(r.sessionId).workspace)
    .map(([workspace, items]) => {
      const s = summarize(items);
      const comparison = groups(items, (r) => r.agent)
        .map(([agent, runs]) => {
          const { totalTokens, avgTokensPerRun, cacheHitRate } = summarize(runs);
          return { agent, runs: runs.length, totalTokens, avgTokensPerRun, cacheHitRate };
        })
        .sort(byTokens);
      return {
        workspace,
        name: workspaceName(workspace),
        ...volume(s),
        share: ratio(s.totalTokens, total),
        wastedTokens: s.wastedTokens,
        cacheHitRate: s.cacheHitRate,
        sessions: s.uniqueSessions,
        topAgent: comparison[0]!.agent,
        comparison: comparison.filter((a) => a.runs >= 3),
      };
    })
    .sort(byTokens);
}

function sessionStats(items: AnalyticsRun[], info: Identity) {
  let first = items[0]!,
    last = first;
  for (const item of items) {
    if (item.startedAt < first.startedAt) first = item;
    if (item.startedAt >= last.startedAt) last = item;
  }
  return {
    ...info,
    ...efficiency(summarize(items)),
    agents: distinct(items.map((r) => r.agent)),
    models: distinct(items.map((r) => r.model)),
    compactions: items.filter((r) => r.kind === 'compact').length,
    lastRunAt: last.startedAt,
    firstInput: first.inputTokens,
    lastInput: last.inputTokens,
  };
}

function sessionGroups(rows: AnalyticsRun[], index: TaskIndex) {
  return groups(rows, (r) => r.sessionId)
    .map(([id, items]) => {
      const { own, root, parentTitle } = index.tree(id);
      const stats = sessionStats(items, index.label(id));
      return { ...stats, parentTitle, own, root, items };
    })
    .sort(byTokens);
}

function roots(sessions: ReturnType<typeof sessionGroups>) {
  return groups(sessions, (s) => s.root.key)
    .map(([rootKey, group]) => {
      const root = group[0]!.root;
      const rows = group.flatMap((s) => s.items);
      const s = summarize(rows);
      const ownTokens = group.find((item) => item.sessionId === root.sessionId)?.totalTokens ?? 0;
      // Each descendant contributes only its own runs, even when it has children.
      const children = group
        .filter((item) => item.sessionId !== root.sessionId)
        .map((item) => {
          const {
            sessionId,
            taskId,
            shortId,
            title,
            totalTokens,
            uncachedInputTokens,
            cacheReadTokens,
            outputTokens,
            wastedTokens,
            cacheHitRate,
            runs,
          } = item;
          return {
            key: item.own.key,
            taskId,
            sessionId,
            shortId,
            title,
            agent: item.items[0]!.agent,
            totalTokens,
            shareOfRoot: ratio(totalTokens, s.totalTokens),
            uncachedInputTokens,
            cacheReadTokens,
            outputTokens,
            wastedTokens,
            cacheHitRate,
            runs,
          };
        })
        .sort(byTokens);
      return {
        rootKey,
        rootTaskId: root.taskId,
        rootSessionId: root.sessionId,
        shortId: root.shortId,
        title: root.title,
        workspace: root.workspace,
        status: root.status,
        orphaned: root.orphaned,
        ...volume(s),
        ownTokens,
        childrenTokens: s.totalTokens - ownTokens,
        reasoningTokens: s.reasoningTokens,
        wastedTokens: s.wastedTokens,
        cacheHitRate: s.cacheHitRate,
        agents: distinct(rows.map((r) => r.agent)),
        children,
      };
    })
    .sort(byTokens)
    .slice(0, 50);
}

export interface UsageInsight {
  type: 'context_bloat' | 'low_cache' | 'waste' | 'reasoning' | 'agent_compare';
  severity: 'high' | 'medium' | 'info';
  title: string;
  message: string;
  sessionId?: string;
  agent?: string;
  workspace?: string;
  metrics: Record<string, number>;
  comparison?: ReturnType<typeof workspaces>[number]['comparison'];
}
const percent = (n: number) => (100 * n).toFixed(1) + '%';

function insights(
  summary: UsageAnalyticsSummary,
  sessions: ReturnType<typeof sessionStats>[],
  byAgent: ReturnType<typeof agents>,
  byWorkspace: ReturnType<typeof workspaces>,
) {
  const result: UsageInsight[] = [];
  const { wastedTokens, wasteRatio } = summary;
  if (wastedTokens > 0 && (wasteRatio >= 0.08 || wastedTokens >= 200_000)) {
    const top = sessions.reduce((a, b) => (a.wastedTokens >= b.wastedTokens ? a : b));
    result.push({
      type: 'waste',
      severity: 'high',
      sessionId: top.sessionId,
      title: '失败或中断消耗',
      message: `失败或中断消耗 ${wastedTokens} tokens（${percent(wasteRatio)}）。先检查「${top.title}」的失败与重试记录（${top.wastedTokens} tokens）。`,
      metrics: { wastedTokens, wasteRatio, sessionWastedTokens: top.wastedTokens },
    });
  }
  // Keep the largest qualifying session for each signal so a busy workspace
  // cannot crowd other kinds of recommendations out of the report.
  const bloated = sessions.find(
    (s) =>
      s.runs >= 4 &&
      !s.compactions &&
      (s.inputTokens / s.runs >= 500_000 ||
        (s.lastInput >= 300_000 && s.lastInput >= 2 * s.firstInput)),
  );
  if (bloated) {
    const { sessionId, title, firstInput, lastInput, inputTokens, runs } = bloated;
    result.push({
      type: 'context_bloat',
      severity: 'high',
      sessionId,
      title: '上下文增长',
      message: `「${title}」运行 ${runs} 轮未压缩，平均输入 ${Math.round(inputTokens / runs)} tokens。建议压缩上下文或拆分子任务。`,
      metrics: { runs, avgInput: inputTokens / runs, firstInput, lastInput },
    });
  }
  for (const targets of [sessions, byAgent]) {
    const low = targets.find(
      (s) => s.runs >= 5 && s.inputTokens >= 100_000 && s.cacheHitRate < 0.4,
    );
    if (low) {
      const { runs, inputTokens, cacheHitRate } = low;
      result.push({
        type: 'low_cache',
        severity: 'medium',
        title: '缓存命中率偏低',
        ...('sessionId' in low ? { sessionId: low.sessionId } : { agent: low.agent }),
        message: `${'title' in low ? low.title : low.agent} 缓存命中率为 ${percent(cacheHitRate)}。检查排队延迟、会话重置或频繁切换配置与模型是否导致 Prompt Cache 失效。`,
        metrics: { runs, inputTokens, cacheHitRate },
      });
    }
    const heavy = targets.find(
      (s) => s.runs >= 3 && s.outputTokens >= 10_000 && s.reasoningRatio >= 0.65,
    );
    if (heavy) {
      const { runs, outputTokens, reasoningRatio } = heavy;
      result.push({
        type: 'reasoning',
        severity: 'medium',
        title: '思考占比较高',
        ...('sessionId' in heavy ? { sessionId: heavy.sessionId } : { agent: heavy.agent }),
        message: `${'title' in heavy ? heavy.title : heavy.agent} 思考占输出的 ${percent(reasoningRatio)}。日常或监控子任务可将推理强度调为 low 或 medium。`,
        metrics: { runs, outputTokens, reasoningRatio },
      });
    }
  }
  for (const { workspace, name, comparison } of byWorkspace) {
    if (comparison.length < 2 || workspace === 'unknown') continue;
    const detail = comparison
      .map(
        (a) =>
          `${a.agent} 平均每轮 ${Math.round(a.avgTokensPerRun)} tokens，缓存命中率 ${percent(a.cacheHitRate)}`,
      )
      .join('；');
    result.push({
      type: 'agent_compare',
      severity: 'info',
      title: '工作区 Agent 对比',
      workspace,
      comparison,
      message: `${name} 中，${detail}。下次选择 Agent 时可对照同类任务的用量与命中率。`,
      metrics: { agents: comparison.length },
    });
    if (result.length >= 8) break;
  }
  return result;
}

// The CSV needs labels even for sessions outside the top 50. Keep this small
// lookup off the JSON wire and never retain raw ledger rows or session objects.
const exportContext = Symbol('usage export');
export function computeUsageAnalytics(input: UsageAnalyticsInput) {
  const { query, runs, previousRuns = [] } = input;
  const { window, previous } = analyticsWindow(query);
  const index = taskIndex(input);
  const bounded = runs.filter((r) => within(r, window));
  const workspaceOf = (r: UsageRun) => index.label(r.sessionId).workspace;
  const filters = {
    availableAgents: distinct(bounded.map((r) => r.agent)),
    availableModels: distinct(bounded.map(modelOf)),
    availableWorkspaces: distinct(bounded.map(workspaceOf)).map((path) => ({
      path,
      name: workspaceName(path),
    })),
  };
  const selected = (r: UsageRun) => matches(r, workspaceOf(r), query);
  const previousSummary = previous
    ? summarize(previousRuns.filter((r) => within(r, previous) && selected(r)).map(normalize))
    : null;
  const rows = bounded.filter(selected).map(normalize);
  const summary = summarize(rows);
  const byAgent = agents(rows, summary.totalTokens);
  const workspaceGroups = workspaces(rows, summary.totalTokens, index);
  const sessionList = sessionGroups(rows, index);
  const outlierRuns = rows
    .slice()
    .sort(byTokens)
    .slice(0, 20)
    .map(({ stageId: _stage, wastedTokens: _wasted, cacheHitRate: _rate, ...run }) => {
      const { taskId, shortId, title } = index.label(run.sessionId);
      return { ...run, taskId, shortId, title };
    });
  return {
    window,
    summary,
    previousSummary,
    filters,
    timeSeries: series(rows, window.groupBy === 'hour' ? hour : day),
    byAgent,
    byWorkspace: workspaceGroups.map(({ comparison: _comparison, ...ws }) => ws),
    rootTasks: roots(sessionList),
    topSessions: sessionList
      .slice(0, 50)
      .map(
        ({ items: _items, own: _own, root: _root, firstInput: _first, lastInput: _last, ...s }) =>
          s,
      ),
    outlierRuns,
    insights: insights(summary, sessionList, byAgent, workspaceGroups),
    [exportContext]: { labels: index.labels, query: { ...query } },
  };
}
export type UsageAnalyticsReport = ReturnType<typeof computeUsageAnalytics>;

export function computeSessionUsageDrilldown({
  sessionId,
  runs,
  session,
  catalogEntry,
  stages = [],
}: {
  sessionId: string;
  runs: readonly UsageRun[];
  session?: Session;
  catalogEntry?: TaskCatalogEntry;
  stages?: readonly AgentStage[];
}) {
  const info = identity(sessionId, session, catalogEntry);
  const rows = runs
    .filter((r) => r.sessionId === sessionId)
    .map(normalize)
    .sort((a, b) => a.startedAt - b.startedAt);
  const summary = summarize(rows);
  const stageMap = new Map(stages.filter((s) => s.sessionId === sessionId).map((s) => [s.id, s]));
  const byStage = groups(rows, (r) => r.stageId ?? 'legacy:' + r.agent)
    .map(([stageId, items]) => {
      const stage = stageMap.get(stageId);
      const s = summarize(items);
      return {
        stageId,
        ordinal: stage?.ordinal ?? 0,
        agent: stage?.agent ?? items[0]!.agent,
        ...volume(s),
        reasoningTokens: s.reasoningTokens,
      };
    })
    .sort((a, b) => a.ordinal - b.ordinal);
  return {
    ...info,
    summary,
    byStage,
    runs: rows,
    insights: insights(summary, rows.length ? [sessionStats(rows, info)] : [], [], []),
  };
}
export type SessionUsageDrilldown = ReturnType<typeof computeSessionUsageDrilldown>;

function csvCell(value: string | number | boolean | undefined) {
  let text = String(value ?? '');
  if (/^[=+@\t\r-]/.test(text)) text = "'" + text;
  return /[,"\r\n]/.test(text) ? '"' + text.replaceAll('"', '""') + '"' : text;
}
export function formatUsageAnalyticsCsv(report: UsageAnalyticsReport, runs: readonly UsageRun[]) {
  const { labels, query } = report[exportContext];
  const lines = [
    'startedAt,sessionId,taskId,title,workspace,agent,model,kind,status,durationSec,totalTokens,inputTokens,uncachedInputTokens,cacheReadTokens,cacheWriteTokens,outputTokens,reasoningTokens,cacheHitRate,partial',
  ];
  for (const run of runs) {
    const info = labels.get(run.sessionId);
    if (!info || !within(run, report.window) || !matches(run, info.workspace, query)) continue;
    const r = normalize(run);
    lines.push(
      [
        new Date(r.startedAt).toISOString(),
        r.sessionId,
        info.taskId,
        info.title,
        info.workspace,
        r.agent,
        r.model,
        r.kind,
        r.status,
        r.durationMs / 1000,
        r.totalTokens,
        r.inputTokens,
        r.uncachedInputTokens,
        r.cacheReadTokens,
        r.cacheWriteTokens,
        r.outputTokens,
        r.reasoningTokens,
        r.cacheHitRate,
        r.partial,
      ]
        .map(csvCell)
        .join(','),
    );
  }
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}
