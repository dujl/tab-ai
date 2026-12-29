import { timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import type { Manager } from '../core/manager.js';
import type { SetupService } from '../setup/service.js';
import {
  handleRouteError,
  json,
  serveStaticAsset,
  type RouteContext,
  type RouteHandler,
  type StateCache,
} from './http.js';
import { handleAnalyticsRoutes } from './routes/analytics.js';
import { handleChannelRoutes, handleHealthz } from './routes/channels.js';
import { handleContinuityRoutes } from './routes/continuity.js';
import { handleGitRoutes } from './routes/git.js';
import { handleScriptRoutes } from './routes/scripts.js';
import { handleSessionRoutes } from './routes/sessions.js';
import { handleSetupRoutes } from './routes/setup.js';
import { createSseHub, type DashboardOptions } from './routes/sse.js';
import { handleTaskRoutes } from './routes/tasks.js';

const publicDirUrl = new URL('./public/', import.meta.url);
const publicFiles = new Map([
  ['/', 'index.html'],
  ['/work', 'index.html'],
  ['/analytics', 'index.html'],
  ['/usage-analytics.js', 'usage-analytics.js'],
  ['/usage-analytics.css', 'usage-analytics.css'],
  ['/split-pane.js', 'split-pane.js'],
  ['/approval-card.js', 'approval-card.js'],
  ['/transcript-view.js', 'transcript-view.js'],
  ['/workbench.js', 'workbench.js'],
  ['/diff-drawer.js', 'diff-drawer.js'],
  ['/scripts-drawer.js', 'scripts-drawer.js'],
  ['/action-dialog.js', 'action-dialog.js'],
  ['/markdown.js', 'markdown.js'],
  ['/math-render.js', 'math-render.js'],
  ['/syntax-highlight.js', 'syntax-highlight.js'],
  ['/notifications.js', 'notifications.js'],
  ['/markdown.css', 'markdown.css'],
  ['/vendor/marked-15.0.12.js', 'vendor/marked-15.0.12.js'],
  ['/work-navigation.js', 'work-navigation.js'],
  ['/history-search.js', 'history-search.js'],
  ['/workbench-extras.js', 'workbench-extras.js'],
  ['/work-settings.js', 'work-settings.js'],
  ['/continuity.js', 'continuity.js'],
  ['/workbench.css', 'workbench.css'],
  ['/setup', 'setup.html'],
  ['/tab-ai.png', 'tab-ai.png'],
  ['/style.css', 'style.css'],
  ['/theme.js', 'theme.js'],
  ['/app.js', 'app.js'],
  ['/composer-enhancements.js', 'composer-enhancements.js'],
  ['/command-palette.js', 'command-palette.js'],
  ['/approval-drawer.js', 'approval-drawer.js'],
  ['/sse-client.js', 'sse-client.js'],
  ['/approval-labels.js', 'approval-labels.js'],
  ['/approval-policy-save.js', 'approval-policy-save.js'],
  ['/transcript-scroll.js', 'transcript-scroll.js'],
  ['/setup.js', 'setup.js'],
  ['/dashboard.js', 'dashboard.js'],
  ['/task-structure.js', 'task-structure.js'],
  ['/agent-relay.js', 'agent-relay.js'],
]);
const contentTypes = new Map([
  ['html', 'text/html; charset=utf-8'],
  ['js', 'text/javascript; charset=utf-8'],
  ['css', 'text/css; charset=utf-8'],
  ['png', 'image/png'],
]);

export function createDashboard(
  manager: Manager,
  token: string,
  setupOrOptions?: SetupService | DashboardOptions,
  options: DashboardOptions = {},
) {
  const setup = setupOrOptions && 'storage' in setupOrOptions ? setupOrOptions : undefined;
  const streams = createSseHub(
    manager,
    setupOrOptions && 'heartbeatMs' in setupOrOptions ? setupOrOptions : options,
  );
  const routes: RouteHandler[] = [
    streams.handle,
    handleAnalyticsRoutes,
    handleSetupRoutes,
    handleContinuityRoutes,
    handleChannelRoutes,
    handleTaskRoutes,
    handleGitRoutes,
    handleScriptRoutes,
    handleSessionRoutes,
  ];
  let stateCache: StateCache | undefined;
  const cache = {
    getStateCache: () => stateCache,
    setStateCache(value: StateCache | undefined) {
      stateCache = value;
    },
    invalidateStateCache() {
      stateCache = undefined;
    },
  };
  const server = createServer((request, response) => {
    void (async () => {
      response.setHeader('Cache-Control', 'no-store');
      response.setHeader('X-Content-Type-Options', 'nosniff');
      response.setHeader('Referrer-Policy', 'no-referrer');
      response.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data: blob:; media-src 'self' blob:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
      );
      const port =
        typeof server.address() === 'object'
          ? (server.address() as { port: number })?.port
          : manager.config.port;
      const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
      if (manager.config.dashboardLanHost) hosts.push(`${manager.config.dashboardLanHost}:${port}`);
      if (!hosts.includes(request.headers.host ?? ''))
        return json(response, 403, { error: 'Invalid host' });
      if (
        request.headers.origin &&
        !hosts.map((h) => `http://${h}`).includes(request.headers.origin)
      )
        return json(response, 403, { error: 'Invalid origin' });
      const url = new URL(request.url ?? '/', `http://${hosts[0]}`);
      const path = url.pathname;
      const method = request.method ?? '';
      const ctx: RouteContext = {
        manager,
        setup,
        hosts,
        url,
        path,
        method,
        request,
        response,
        ...cache,
      };
      if (handleHealthz(ctx)) return;
      const file = publicFiles.get(path);
      if (method === 'GET' && file)
        return serveStaticAsset(request, response, publicDirUrl, file, contentTypes);
      const provided = Buffer.from(
        request.headers.authorization?.match(/^Bearer (.+)$/i)?.[1] ?? '',
      );
      const expected = Buffer.from(token);
      if (provided.length !== expected.length || !timingSafeEqual(provided, expected))
        return json(response, 401, { error: '需要本地访问令牌' });
      if (method !== 'GET' && manager.isClosing?.())
        return json(response, 503, { error: '服务正在关闭，暂不接受新写入请求' });
      for (const handle of routes) {
        if (await handle(ctx)) return;
      }
      json(response, 404, { error: 'Not found' });
    })().catch((error) => handleRouteError(response, error));
  });
  // Node emits 'close' only once active responses have finished.
  const close = server.close.bind(server);
  server.close = (callback) => {
    streams.closeAll();
    return close(callback);
  };
  server.on('close', streams.closeAll);
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  return server;
}
