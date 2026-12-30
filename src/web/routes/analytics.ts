import { createHash } from 'node:crypto';
import { z } from 'zod';
import { agentKinds } from '../../core/types.js';
import {
  analyticsWindow,
  computeSessionUsageDrilldown,
  computeUsageAnalytics,
  formatUsageAnalyticsCsv,
} from '../../core/usage-analytics.js';
import { HttpError, json, type RouteContext, type StateCache } from '../http.js';

const timestamp = z
  .string()
  .regex(/^\d+$/)
  .transform(Number)
  .pipe(z.number().int().max(8640000000000000));
const bounds = {
  range: z.enum(['24h', '7d', '30d', 'all']).default('7d'),
  since: timestamp.optional(),
  until: timestamp.optional(),
};
const querySchema = z.strictObject({
  ...bounds,
  agent: z.enum(agentKinds).optional(),
  model: z.string().trim().min(1).max(300).optional(),
  workspace: z
    .string()
    .min(1)
    .max(4096)
    .refine((s) => !!s.trim())
    .optional(),
  status: z.enum(['all', 'completed', 'wasted']).default('all'),
  groupBy: z.enum(['auto', 'hour', 'day']).default('auto'),
});
const exportSchema = querySchema.extend({ format: z.enum(['csv', 'json']).default('csv') });
const drilldownSchema = z.strictObject({ ...bounds, range: bounds.range.default('all') });
const sessionIdSchema = z
  .string()
  .max(128)
  .regex(/^[a-zA-Z0-9_-]+$/);
const caches = new WeakMap<RouteContext['manager'], Map<string, StateCache>>();

export function handleAnalyticsRoutes({
  manager,
  url,
  path,
  method,
  response,
}: RouteContext): boolean {
  const base = '/api/analytics/usage';
  const drilldown = /^\/api\/analytics\/usage\/sessions\/([^/]+)$/.exec(path);
  const download = path === base + '/export';
  if (method !== 'GET' || (!drilldown && !download && path !== base)) return false;

  const params = Object.fromEntries(url.searchParams);
  if (Object.keys(params).length !== url.searchParams.size)
    throw new HttpError(400, '查询参数重复');
  const now = Date.now();
  const store = manager.store;
  if (drilldown) {
    const sessionId = sessionIdSchema.parse(decodeURIComponent(drilldown[1]!));
    const { window } = analyticsWindow({ ...drilldownSchema.parse(params), now });
    if (window.since > window.until) throw new HttpError(400, '起始时间不能晚于结束时间');
    const session = store.get(sessionId);
    const runs = store.usage.listBySession(sessionId, window);
    if (!session && !runs.length) throw new HttpError(404, '会话不存在');
    const catalogEntry = manager.taskCatalog().find((e) => e.sessionId === sessionId);
    return json(
      response,
      200,
      computeSessionUsageDrilldown({
        sessionId,
        session,
        runs,
        catalogEntry,
        stages: store.stages.list(sessionId),
      }),
    );
  }

  const { format, ...filters } = download
    ? exportSchema.parse(params)
    : { ...querySchema.parse(params), format: undefined };
  const query = { ...filters, now };
  const { window, previous } = analyticsWindow(query);
  if (window.since > window.until) throw new HttpError(400, '起始时间不能晚于结束时间');
  const cache = caches.get(manager) ?? new Map<string, StateCache>();
  const key = JSON.stringify([store.writeRevision, store.revision, filters]);
  const cached = cache.get(key);
  if (download)
    response.setHeader(
      'Content-Disposition',
      `attachment; filename="tab-ai-token-usage-${query.range}.${format}"`,
    );
  if (format !== 'csv' && cached && now < cached.expires)
    return json(response, 200, undefined, cached);

  const runs = store.usage.listByRange(window);
  const previousRuns = previous ? store.usage.listByRange(previous) : [];
  const sessions = store.list();
  const catalog = manager.taskCatalog({ sessions });
  const report = computeUsageAnalytics({ runs, previousRuns, sessions, catalog, query });
  if (format === 'csv') {
    response.setHeader('Content-Type', 'text/csv; charset=utf-8');
    response.end(formatUsageAnalyticsCsv(report, runs));
    return true;
  }
  const body = JSON.stringify(report);
  const entry = {
    key,
    body,
    expires: now + 15_000,
    etag: 'W/"' + createHash('sha256').update(body).digest('hex') + '"',
  };
  for (const [k, v] of cache) if (v.expires <= now) cache.delete(k);
  if (cache.size >= 16) cache.delete(cache.keys().next().value!);
  cache.set(key, entry);
  caches.set(manager, cache);
  return json(response, 200, undefined, entry);
}
