import { createHash } from 'node:crypto';
import { z } from 'zod';
import { isSessionPlanMode } from '../../core/execution-policy.js';
import { applyTaskBatch } from '../../core/manager/batch-operations.js';
import { recoveryInputSchema } from '../../core/task-recovery.js';
import { searchTasks } from '../../core/task-search.js';
import { body, json, type RouteContext } from '../http.js';

function sendState(ctx: RouteContext): boolean {
  const { manager, response } = ctx;
  // Channel connectivity, live interactions and turn deadlines can change without a write.
  const now = Date.now();
  const live = {
    steerableRuns: manager.steerableRuns(),
    interactions: manager.interactions(),
    delegatedQuestions: manager.questions.views(),
    agentCatalog: manager.agentCatalog(),
    workspaces: Object.keys(manager.config.workspaces),
    workspacePaths: { ...manager.config.workspaces },
    unavailableWorkspaces: manager.config.unavailableWorkspaces ?? {},
    turnTimeoutMs: manager.config.turnTimeoutMs,
    concurrency: { active: manager.activeCount(), limit: manager.config.maxConcurrentRuns },
    defaultWorkspace: manager.config.defaultWorkspace,
    defaultAgent: manager.config.defaultAgent,
    defaultInstructions: manager.config.defaultInstructions ?? '',
    channels: manager.config.channels.map((c) => ({
      id: c.id,
      type: c.type,
      displayName: c.displayName ?? c.id,
      allowedUserCount: c.allowedUsers.length,
      connection: manager.channelStates.get(c.id),
      manager: c.manager === true,
      ...(c.type === 'lark' ? { groupModes: c.groupModes ?? {} } : {}),
      ...(c.type === 'wecom' ? { contextGroups: c.contextGroups ?? [] } : {}),
      ...(c.defaultWorkspace ? { defaultWorkspace: c.defaultWorkspace } : {}),
    })),
  };
  const key = JSON.stringify([manager.store.stateRevision, manager.dashboardActivity(), live]);
  const stateCache = ctx.getStateCache();
  if (stateCache?.key === key && now < stateCache.expires)
    return json(response, 200, undefined, stateCache);
  const sessions = manager.store.list();
  const allStages = manager.store.stages.listAll();
  const tasks = manager.tasks.snapshot(manager.store.taskRecords());
  const catalog = manager.taskCatalog({
    sessions,
    tasks,
    interactions: live.interactions,
    delegatedQuestions: live.delegatedQuestions,
  });
  const continuity = manager.continuity.state();
  const body = JSON.stringify({
    ...live,
    workspaceConflicts: manager.workspaceConflicts(sessions),
    sessions: sessions.map((session) => ({
      ...session,
      planMode: isSessionPlanMode(session),
      activeRun: manager.activeRun(session.id),
    })),
    sessionUsage: manager.usageSummaries({ sessions, catalog }),
    tasks,
    messageQueues: manager.tasks.userQueues(tasks),
    sessionReportStates: manager.store.reports.statuses(),
    unifiedTaskModel: manager.store.taskModelUnified(),
    taskFollowUps: true,
    taskPresentation: true,
    followUpReopensTask: true,
    rootTaskAcceptance: true,
    retryAcceptance: true,
    taskRename: true,
    childStartMode: true,
    taskNodes: catalog,
    continuity,
    agentRelay: true,
    agentStageStates: Object.fromEntries(
      sessions.map((s) => [
        s.id,
        (allStages.get(s.id) ?? []).map((t) => ({
          id: t.id,
          ordinal: t.ordinal,
          agent: t.agent,
          state: t.state,
          reason: t.reason,
          phase: t.transition?.phase,
          error: t.transition?.error,
        })),
      ]),
    ),
    executionRecords: true,
    tokenUsage: true,
    scopedApprovals: true,
    mcpElicitation: true,
    dualEntryTasks: true,
    agentPlans: true,
    sessionCapabilities: manager.sessionCapabilities(sessions),
  });
  const expires = Math.min(
    Infinity,
    ...[
      ...live.interactions.map((i) => i.expiresAt ?? Infinity),
      ...continuity.invitations.map((i) => i.expires),
      ...continuity.requests.map((i) => i.expires),
      ...continuity.challenges.map((i) => i.expires),
    ].filter((time) => time > now),
  );
  const next = {
    key,
    expires,
    body,
    etag: '"' + createHash('sha256').update(body).digest('hex') + '"',
  };
  ctx.setStateCache(next);
  return json(response, 200, undefined, next);
}

export async function handleTaskRoutes(ctx: RouteContext): Promise<boolean> {
  const { manager, path, method, request, response, url } = ctx;
  if (method === 'GET' && path === '/api/state') return sendState(ctx);
  if (path === '/api/experiences' && method === 'GET') {
    const query = url.searchParams,
      sessionId = query.get('sessionId');
    const session = sessionId ? manager.store.get(sessionId) : undefined;
    if (sessionId && !session) return json(response, 404, { error: '会话不存在' });
    return json(response, 200, {
      experiences: session
        ? manager.reports.experiences(session, query.get('q') ?? '')
        : manager.store.reports.experiences(undefined, query.get('q') ?? ''),
    });
  }
  if (path === '/api/task-nodes/search' && method === 'POST') {
    const { query } = z
      .object({ query: z.string().trim().min(1).max(4096) })
      .parse(await body(request));
    const hits = await searchTasks(
      manager.taskCatalog(),
      manager.store,
      query,
      () => response.destroyed,
    );
    if (!response.destroyed) return json(response, 200, { hits });
    return true;
  }
  if (path === '/api/task-templates') {
    if (method === 'GET') return json(response, 200, { templates: manager.store.templates.list() });
    if (method === 'POST')
      return json(response, 201, {
        template: manager.store.templates.create(await body(request)),
      });
  }
  const templateMatch = /^\/api\/task-templates\/([^/]+)$/.exec(path);
  if (templateMatch && (method === 'PUT' || method === 'DELETE')) {
    const id = templateMatch[1]!;
    if (method === 'PUT') {
      const template = manager.store.templates.update(id, await body(request));
      if (template) return json(response, 200, { template });
    } else if (manager.store.templates.delete(id)) return json(response, 200, { ok: true, id });
    return json(response, 404, { error: '模板不存在' });
  }
  if (path === '/api/task-nodes/batch' && method === 'POST') {
    const result = applyTaskBatch(manager, await body(request));
    ctx.invalidateStateCache();
    return json(response, 200, result);
  }
  if (path === '/api/task-nodes/models' && method === 'POST')
    return json(response, 200, { models: await manager.dashboardModels(await body(request)) });
  if (path === '/api/task-nodes' && method === 'GET')
    return json(response, 200, { tasks: manager.taskCatalog() });
  if (path === '/api/task-nodes' && method === 'POST')
    return json(response, 201, await manager.createDashboardTask(await body(request)));
  const renameMatch = /^\/api\/task-nodes\/((?:session|task):[0-9a-f-]{36})\/rename$/.exec(path);
  if (renameMatch && method === 'POST') {
    const { title, expectedTitle } = z
      .object({ title: z.string(), expectedTitle: z.string() })
      .strict()
      .parse(await body(request));
    return json(response, 200, manager.renameDashboardTask(renameMatch[1]!, title, expectedTitle));
  }
  const nodeChildMatch = /^\/api\/task-nodes\/((?:session|task):[0-9a-f-]{36})\/children$/.exec(
    path,
  );
  if (nodeChildMatch && method === 'POST')
    return json(
      response,
      201,
      await manager.createDashboardTask(await body(request), nodeChildMatch[1]!),
    );
  const childMatch = /^\/api\/tasks\/([0-9a-f-]{36})\/children$/.exec(path);
  if (childMatch && method === 'POST') {
    const parent = manager.store.taskRecord(childMatch[1]!);
    if (!parent?.sessionId) return json(response, 404, { error: '父任务会话不存在' });
    const input = await body(request);
    manager.tasks.adoptSession(parent.sessionId);
    return json(
      response,
      201,
      await manager.tasks.createChild(parent.sessionId, input, { origin: 'user' }),
    );
  }
  if (path === '/api/tasks' && method === 'GET')
    return json(response, 200, { tasks: manager.tasks.snapshot() });
  if (path === '/api/tasks' && method === 'POST')
    return json(response, 201, await manager.createTask(await body(request)));
  const diagnosisMatch = /^\/api\/tasks\/([0-9a-f-]{36})\/diagnose$/.exec(path);
  if (diagnosisMatch && method === 'GET') {
    const task = manager.store.taskRecord(diagnosisMatch[1]!);
    if (!task?.sessionId) return json(response, 404, { error: '任务会话不存在' });
    return json(response, 200, await manager.tasks.diagnose(task.sessionId, task.id));
  }
  const taskMatch =
    /^\/api\/tasks\/([0-9a-f-]{36})\/(message|pause|resume|cancel|recover|accept|retry-acceptance)$/.exec(
      path,
    );
  if (taskMatch && method === 'POST') {
    const task = manager.store.taskRecord(taskMatch[1]!);
    if (!task) return json(response, 404, { error: '任务不存在' });
    const operation = taskMatch[2];
    if (operation === 'retry-acceptance') {
      const { items } = z
        .object({
          items: z
            .array(
              z
                .object({
                  id: z.string().uuid(),
                  revision: z.number().int().positive(),
                  jobId: z.string().uuid(),
                })
                .strict(),
            )
            .min(1)
            .max(100),
        })
        .strict()
        .parse(await body(request));
      manager.tasks.retryAcceptance(task.id, items);
      return json(response, 200, { requested: items.length });
    }
    if (operation === 'accept') {
      const { revision } = z
        .object({ revision: z.number().int().positive() })
        .strict()
        .parse(await body(request));
      return json(response, 200, {
        task: manager.tasks.acceptRoot(task.id, revision, 'dashboard'),
      });
    }
    if (operation === 'recover') {
      if (!task.sessionId) throw Error('任务会话不存在');
      return json(response, 200, {
        recovery: await manager.tasks.recover(
          task.sessionId,
          task.id,
          recoveryInputSchema.parse(await body(request)),
        ),
      });
    }
    if (operation === 'message') {
      const data = z
        .object({ text: z.string().min(1).max(16000), key: z.string().min(1).max(200) })
        .strict()
        .parse(await body(request));
      if (!task.sessionId) throw new Error('任务尚未创建会话');
      if (task.executionMode === 'interactive') manager.submit(task.sessionId, data.text);
      else manager.tasks.enqueueUser(task.sessionId, data.text, data.key);
    } else if (operation === 'pause') manager.tasks.pause(task.id);
    else if (operation === 'resume') manager.tasks.resume(task.id);
    else manager.tasks.cancel(task.id);
    return json(response, 200, { task: manager.store.taskRecord(task.id) });
  }

  return false;
}
