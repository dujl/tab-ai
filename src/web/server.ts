import { executionPolicySchema } from '../core/execution-policy.js';
import { agentKindSchema } from '../core/agent-kind.js';
import { approvalModes, selectedApprovalPolicy } from '../core/approval-policy.js';
import { executionRecords } from '../core/execution-records.js';
import { usageBreakdown } from '../core/token-usage.js';
import { agentPlans } from '../core/agent-plans.js';
import { groupModeInput, groupModePermissionHint } from '../core/group-mode.js';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createHash, timingSafeEqual } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { z } from 'zod';
import { inputVersion } from '../core/task-catalog.js';
import { Manager } from '../core/manager.js';
import { errorMessage } from '../core/types.js';
import { type SetupService } from '../setup/service.js';
import { GUIDES } from '../setup/providers.js';
import { agentSettingsSchema } from '../core/session-settings.js';
import { recoveryInputSchema } from '../core/task-recovery.js';
import { instructionsSchema } from '../core/session-instructions.js';
import { searchTasks } from '../core/task-search.js';
import { isTaskFollowUp, needsUserAcceptance } from '../core/task-model.js';
import { workspaceDocument } from '../core/workspace-document.js';

const publicFiles = new Map([
  ['/', 'index.html'],
  ['/work', 'index.html'],
  ['/workbench.js', 'workbench.js'],
  ['/action-dialog.js', 'action-dialog.js'],
  ['/markdown.js', 'markdown.js'],
  ['/markdown.css', 'markdown.css'],
  ['/vendor/marked-15.0.12.js', 'vendor/marked-15.0.12.js'],
  ['/work-navigation.js', 'work-navigation.js'],
  ['/history-search.js', 'history-search.js'],
  ['/work-settings.js', 'work-settings.js'],
  ['/continuity.js', 'continuity.js'],
  ['/workbench.css', 'workbench.css'],
  ['/setup', 'setup.html'],
  ['/tab-ai.png', 'tab-ai.png'],
  ['/style.css', 'style.css'],
  ['/theme.js', 'theme.js'],
  ['/app.js', 'app.js'],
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

async function body(request: IncomingMessage): Promise<unknown> {
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const data of request) {
    size += data.length;
    if (size > 300_000) throw new Error('请求过大');
    chunks.push(Buffer.from(data));
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown;
}
function json(response: ServerResponse, status: number, data: unknown): void {
  if (status === 200 && response.req.method === 'GET' && response.req.url === '/api/state') {
    const etag = '\"' + createHash('sha256').update(JSON.stringify(data)).digest('hex') + '\"';
    response.setHeader('ETag', etag);
    if (response.req.headers['if-none-match'] === etag) {
      response.writeHead(304);
      response.end();
      return;
    }
  }
  response.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(data));
}
const answerSchema = z.union([
  z
    .object({
      allow: z.boolean(),
      scope: z.enum(['once', 'session', 'auto', 'class']).optional(),
      offerId: z.string().uuid().optional(),
      cancel: z.boolean().optional(),
    })
    .strict(),
  z
    .object({
      answers: z.record(z.string(), z.array(z.string())),
      action: z.enum(['accept', 'decline', 'cancel']).optional(),
    })
    .strict(),
]);

export function createDashboard(manager: Manager, token: string, setup?: SetupService) {
  const server = createServer((request, response) => {
    void (async () => {
      response.setHeader('Cache-Control', 'no-store');
      response.setHeader('X-Content-Type-Options', 'nosniff');
      response.setHeader('Referrer-Policy', 'no-referrer');
      response.setHeader(
        'Content-Security-Policy',
        "default-src 'self'; style-src 'self'; script-src 'self'; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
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
      const path = new URL(request.url ?? '/', `http://${hosts[0]}`).pathname;
      const file = publicFiles.get(path);
      if (request.method === 'GET' && file) {
        const extension = file.slice(file.lastIndexOf('.') + 1);
        response.setHeader(
          'Content-Type',
          contentTypes.get(extension) ?? 'application/octet-stream',
        );
        return response.end(await readFile(new URL(`./public/${file}`, import.meta.url)));
      }
      const provided = Buffer.from(request.headers.authorization?.replace(/^Bearer /, '') ?? '');
      const expected = Buffer.from(token);
      if (provided.length !== expected.length || !timingSafeEqual(provided, expected))
        return json(response, 401, { error: '需要本地访问令牌' });
      if (path.startsWith('/api/setup')) {
        if (!setup)
          return json(response, 503, { error: '此实例未启用接入向导，请使用 tab-ai serve 启动。' });
        if (path === '/api/setup' && request.method === 'GET')
          return json(response, 200, {
            guides: GUIDES,
            workspace: manager.config.defaultWorkspace,
            current: setup.current(),
            drafts: setup.storage.drafts(),
          });
        if (path === '/api/setup/start' && request.method === 'POST')
          return json(response, 202, setup.start(await body(request)));
        const setupMatch = /^\/api\/setup\/([0-9a-f-]{36})(?:\/(confirm|cancel|verify))?$/.exec(
          path,
        );
        if (setupMatch && request.method === 'GET' && !setupMatch[2])
          return json(response, 200, setup.status(setupMatch[1]!));
        if (setupMatch && request.method === 'POST' && setupMatch[2] === 'verify')
          return json(response, 200, setup.verify(setupMatch[1]!, await body(request)));
        if (setupMatch && request.method === 'POST' && setupMatch[2] === 'confirm') {
          const input = z
            .object({
              personal: z
                .object({ sender: z.string(), conversation: z.string(), workspace: z.string() })
                .strict()
                .optional(),
            })
            .strict()
            .parse(
              Number(request.headers['content-length']) || request.headers['transfer-encoding']
                ? await body(request)
                : {},
            );
          const id = setupMatch[1]!,
            prior = setup.status(id),
            p = input.personal;
          if (
            p &&
            (p.workspace !== manager.config.defaultWorkspace ||
              p.sender !== prior.candidate?.sender ||
              p.conversation !== prior.candidate?.conversation)
          )
            throw Error('请核对已配对的私聊及工作区。');
          const done = await setup.confirm(id);
          if (p && prior.phase === 'paired' && done.phase === 'complete' && done.channelId) {
            manager.continuity.enroll(
              {
                platform: done.type,
                account: done.channelId,
                sender: p.sender,
                conversation: p.conversation,
                thread: '',
              },
              p.workspace,
            );
          }
          return json(response, 200, done);
        }
        if (setupMatch && request.method === 'POST' && setupMatch[2] === 'cancel')
          return json(response, 200, await setup.cancel(setupMatch[1]!));
        return json(response, 404, { error: 'Not found' });
      }
      if (path === '/api/continuity' && request.method === 'GET')
        return json(response, 200, manager.continuity.state());
      if (path === '/api/continuity/pairings' && request.method === 'POST')
        return json(response, 201, manager.continuity.pair(await body(request)));
      const pairing = /^\/api\/continuity\/pairings\/([a-f0-9]+)\/confirm$/.exec(path);
      if (pairing && request.method === 'POST')
        return json(response, 200, manager.continuity.confirm(pairing[1]!, await body(request)));
      if (path === '/api/continuity/invitations/options' && request.method === 'GET')
        return json(response, 200, manager.continuity.invitationOptions());
      if (path === '/api/continuity/invitations' && request.method === 'POST')
        return json(response, 201, manager.continuity.invite(await body(request)));
      const invitation = /^\/api\/continuity\/invitations\/([a-f0-9]{16})\/revoke$/.exec(path);
      if (invitation && request.method === 'POST')
        return json(response, 200, manager.continuity.revokeInvitation(invitation[1]!));
      const personal = /^\/api\/continuity\/links\/([a-f0-9-]{36})\/policy$/.exec(path);
      if (personal && request.method === 'POST')
        return json(response, 200, manager.continuity.policy(personal[1]!, await body(request)));
      const requestTargets = /^\/api\/continuity\/requests\/([a-f0-9]{16})$/.exec(path);
      if (requestTargets && request.method === 'GET')
        return json(response, 200, manager.continuity.targets(requestTargets[1]!));
      const decision = /^\/api\/continuity\/requests\/([a-f0-9]{16})\/decision$/.exec(path);
      if (decision && request.method === 'POST')
        return json(response, 200, manager.continuity.decide(decision[1]!, await body(request)));
      const removal = /^\/api\/continuity\/(entries|links)\/([a-f0-9-]+)\/revoke$/.exec(path);
      if (removal && request.method === 'POST')
        return json(
          response,
          200,
          removal[1] === 'links'
            ? manager.continuity.unlink(removal[2]!)
            : manager.continuity.revoke(removal[2]!, await body(request)),
        );
      const entries =
        /^\/api\/task-nodes\/((?:task|session):[a-f0-9-]{36})\/entries(\/preview)?$/.exec(path);
      if (entries && request.method === 'GET' && !entries[2])
        return json(response, 200, manager.continuity.entries(entries[1]!));
      if (entries && request.method === 'POST')
        return json(
          response,
          200,
          entries[2]
            ? manager.continuity.preview(entries[1]!, await body(request))
            : manager.continuity.grant(entries[1]!, await body(request)),
        );
      const reportNoticeMatch =
        /^\/api\/sessions\/([0-9a-f-]{36})\/reports\/([0-9a-f-]{36})\/notifications$/.exec(path);
      if (reportNoticeMatch && request.method === 'POST') {
        z.object({})
          .strict()
          .parse(await body(request));
        return json(response, 202, {
          report: manager.reports.queueNotifications(reportNoticeMatch[1]!, reportNoticeMatch[2]!),
        });
      }
      const reportDocumentMatch =
        /^\/api\/sessions\/([0-9a-f-]{36})\/reports\/([0-9a-f-]{36})\/document$/.exec(path);
      if (reportDocumentMatch && request.method === 'GET') {
        return json(
          response,
          200,
          manager.reports.document(reportDocumentMatch[1]!, reportDocumentMatch[2]!),
        );
      }
      const receivedReportsMatch = /^\/api\/sessions\/([0-9a-f-]{36})\/reports\/received$/.exec(
        path,
      );
      if (receivedReportsMatch && request.method === 'GET') {
        const id = receivedReportsMatch[1]!;
        if (!manager.store.get(id)) return json(response, 404, { error: '会话不存在' });
        return json(response, 200, {
          handoffs: manager.reports
            .history(id)
            .flatMap((e) => ('handoff' in e ? [{ ...e.handoff, at: e.at }] : [])),
        });
      }
      const transcriptMatch = /^\/api\/sessions\/([0-9a-f-]{36})\/transcript$/.exec(path);
      if (transcriptMatch && request.method === 'GET') {
        const id = transcriptMatch[1]!,
          query = new URL(request.url!, `http://${hosts[0]}`).searchParams;
        if (!manager.store.get(id)) return json(response, 404, { error: '会话不存在' });
        const before = query.has('before')
          ? z.coerce.number().int().positive().parse(query.get('before'))
          : undefined;
        const stageId = query.has('stage') ? z.uuid().parse(query.get('stage')) : undefined;
        if (stageId && manager.store.stages.get(stageId)?.sessionId !== id)
          return json(response, 404, { error: '执行阶段不属于本会话' });
        const rows = manager.store.transcriptEvents(id, before, 120, stageId),
          events = rows.slice(0, 120);
        return json(response, 200, {
          events: events.reverse(),
          nextBefore: rows.length > 120 ? events[0]?.id : undefined,
          coverage:
            '框架实际提交的输入、公开回复和工具事件；原生未暴露的内部上下文不在此列，旧轮次可能缺少输入快照。',
        });
      }
      const reportMatch = /^\/api\/sessions\/([0-9a-f-]{36})\/reports$/.exec(path);
      if (reportMatch) {
        const id = reportMatch[1]!;
        if (!manager.store.get(id)) return json(response, 404, { error: '会话不存在' });
        if (request.method === 'GET') {
          const query = new URL(request.url!, `http://${hosts[0]}`).searchParams,
            before = query.get('before');
          return json(response, 200, {
            reports: manager.store.reports.list(
              id,
              20,
              before ? z.coerce.number().int().positive().parse(before) : undefined,
            ),
          });
        }
        if (request.method === 'POST') {
          const data = z
            .object({ key: z.string().uuid().optional() })
            .strict()
            .parse(await body(request));
          return json(response, 202, {
            report: manager.reports.request(
              id,
              'manual',
              data.key ? `manual:${id}:${data.key}` : undefined,
            ),
          });
        }
      }
      if (path === '/api/experiences' && request.method === 'GET') {
        const query = new URL(request.url!, `http://${hosts[0]}`).searchParams,
          sessionId = query.get('sessionId');
        const session = sessionId ? manager.store.get(sessionId) : undefined;
        if (sessionId && !session) return json(response, 404, { error: '会话不存在' });
        return json(response, 200, {
          experiences: session
            ? manager.reports.experiences(session, query.get('q') ?? '')
            : manager.store.reports.experiences(undefined, query.get('q') ?? ''),
        });
      }
      const groupModeMatch = /^\/api\/channels\/([^/]+)\/group-mode$/.exec(path);
      if (path === '/api/management' && request.method === 'POST') {
        const result = await manager.executeManagement(
          await body(request),
          { kind: 'local' },
          setup ? (id, chat, mode) => setup.storage.setGroupMode(id, chat, mode) : undefined,
        );
        return json(response, 200, { ...result, hint: groupModePermissionHint });
      }
      if (groupModeMatch && request.method === 'POST') {
        if (!setup) throw new Error('未配置持久化接入服务');
        const data = groupModeInput.parse(await body(request));
        const result = await manager.executeManagement(
          {
            intent: 'group_mode.set',
            parameters: { botId: decodeURIComponent(groupModeMatch[1]!), ...data },
          },
          { kind: 'local' },
          (id, chat, mode) => setup.storage.setGroupMode(id, chat, mode),
        );
        return json(response, 200, { ...result, hint: groupModePermissionHint });
      }
      const roleMatch = /^\/api\/channels\/([^/]+)\/role$/.exec(path);
      if (roleMatch && request.method === 'POST') {
        if (!setup) throw new Error('未配置持久化接入服务');
        const data = z
          .object({ manager: z.boolean() })
          .strict()
          .parse(await body(request));
        const channel = manager.setBotRole(
          decodeURIComponent(roleMatch[1]!),
          data.manager,
          (id, role) => setup.storage.setManager(id, role),
        );
        return json(response, 200, { id: channel.id, manager: channel.manager });
      }
      const detailsMatch = /^\/api\/channels\/([^/]+)\/details$/.exec(path);
      if (detailsMatch && request.method === 'POST') {
        if (!setup) throw new Error('未配置持久化接入服务');
        const channel = manager.config.channels.find(
          (c) => c.id === decodeURIComponent(detailsMatch[1]!),
        );
        if (!channel) return json(response, 404, { error: '机器人不存在' });
        const details = setup.storage.setDetails(channel.id, await body(request));
        Object.assign(channel, details);
        return json(response, 200, { id: channel.id, ...details });
      }
      const sessionChildMatch = /^\/api\/sessions\/([0-9a-f-]{36})\/children$/.exec(path);
      if (path === '/api/task-nodes/search' && request.method === 'POST') {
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
        return;
      }
      if (path === '/api/task-nodes/models' && request.method === 'POST')
        return json(response, 200, { models: await manager.dashboardModels(await body(request)) });
      if (path === '/api/task-nodes' && request.method === 'GET')
        return json(response, 200, { tasks: manager.taskCatalog() });
      if (path === '/api/task-nodes' && request.method === 'POST')
        return json(response, 201, await manager.createDashboardTask(await body(request)));
      const renameMatch = /^\/api\/task-nodes\/((?:session|task):[0-9a-f-]{36})\/rename$/.exec(
        path,
      );
      if (renameMatch && request.method === 'POST') {
        const { title, expectedTitle } = z
          .object({ title: z.string(), expectedTitle: z.string() })
          .strict()
          .parse(await body(request));
        return json(
          response,
          200,
          manager.renameDashboardTask(renameMatch[1]!, title, expectedTitle),
        );
      }
      const nodeChildMatch = /^\/api\/task-nodes\/((?:session|task):[0-9a-f-]{36})\/children$/.exec(
        path,
      );
      if (nodeChildMatch && request.method === 'POST')
        return json(
          response,
          201,
          await manager.createDashboardTask(await body(request), nodeChildMatch[1]!),
        );
      if (sessionChildMatch && request.method === 'POST')
        return json(
          response,
          201,
          await manager.createChildSession(sessionChildMatch[1]!, await body(request)),
        );
      const childMatch = /^\/api\/tasks\/([0-9a-f-]{36})\/children$/.exec(path);
      if (childMatch && request.method === 'POST') {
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
      if (path === '/api/tasks' && request.method === 'GET')
        return json(response, 200, { tasks: manager.tasks.snapshot() });
      if (path === '/api/tasks' && request.method === 'POST')
        return json(response, 201, await manager.createTask(await body(request)));
      const documentMatch = /^\/api\/sessions\/([^/]+)\/workspace-document$/.exec(path);
      if (documentMatch && request.method === 'GET') {
        const session = manager.store.get(documentMatch[1]!);
        if (!session) return json(response, 404, { error: '会话不存在' });
        const params = new URL(request.url!, 'http://localhost').searchParams;
        const stageId = params.get('stageId'),
          stage = stageId ? manager.store.stages.get(stageId) : undefined;
        if (stageId && (!stage || stage.sessionId !== session.id))
          return json(response, 403, { error: '执行阶段不属于此会话' });
        const doc = await workspaceDocument(
          stage?.workspace ?? session.workspace,
          params.get('path') ?? '',
        );
        return json(response, 200, doc);
      }
      const diagnosisMatch = /^\/api\/tasks\/([0-9a-f-]{36})\/diagnose$/.exec(path);
      if (diagnosisMatch && request.method === 'GET') {
        const task = manager.store.taskRecord(diagnosisMatch[1]!);
        if (!task?.sessionId) return json(response, 404, { error: '任务会话不存在' });
        return json(response, 200, await manager.tasks.diagnose(task.sessionId, task.id));
      }
      const taskMatch =
        /^\/api\/tasks\/([0-9a-f-]{36})\/(message|pause|resume|cancel|recover|accept|retry-acceptance)$/.exec(
          path,
        );
      if (taskMatch && request.method === 'POST') {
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
      if (request.method === 'GET' && path === '/api/state')
        return json(response, 200, {
          sessions: manager.store.list(),
          sessionUsage: manager.usageSummaries(),
          tasks: manager.tasks.snapshot(),
          messageQueues: manager.tasks.userQueues(),
          interactions: manager.interactions(),
          delegatedQuestions: manager.questions.views(),
          sessionReportStates: manager.store.reports.statuses(),
          unifiedTaskModel: manager.store.taskModelUnified(),
          taskFollowUps: true,
          taskPresentation: true,
          followUpReopensTask: true,
          rootTaskAcceptance: true,
          retryAcceptance: true,
          taskRename: true,
          taskNodes: manager.taskCatalog(),
          continuity: manager.continuity.state(),
          agentCatalog: manager.agentCatalog(),
          agentRelay: true,
          agentStageStates: Object.fromEntries(
            manager.store.list().map((s) => [
              s.id,
              manager.store.stages.list(s.id).map((t) => ({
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
          sessionCapabilities: manager.sessionCapabilities(),
          workspaces: Object.keys(manager.config.workspaces),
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
        });
      if (request.method === 'POST' && path === '/api/sessions') {
        const data = z
          .object({
            agent: agentKindSchema,
            workspace: z.string(),
            instructions: instructionsSchema.optional(),
          })
          .strict()
          .parse(await body(request));
        const workspace = manager.config.workspaces[data.workspace];
        if (!workspace) throw new Error('未知工作区');
        const session = manager.createSession(
          {
            route: {
              platform: 'local',
              account: 'dashboard',
              conversation: crypto.randomUUID(),
              thread: '',
              sender: 'local-owner',
            },
          },
          data.agent,
          workspace,
          data.instructions ?? manager.config.defaultInstructions,
        );
        return json(response, 201, session);
      }
      const grants =
        /^\/api\/sessions\/([^/]+)\/(approval-grants(?:\/([^/]+)\/revoke)?|approval-automation\/(pause|resume))$/.exec(
          path,
        );
      if (grants) {
        const id = grants[1]!;
        if (!manager.store.get(id)) return json(response, 404, { error: '会话不存在' });
        if (grants[2] === 'approval-grants' && request.method === 'GET') {
          const {
            automation,
            grants: items,
            revision,
            releasePending,
          } = manager.approvalPolicyInfo(id);
          return json(response, 200, { automation, items, revision, releasePending });
        }
        if (request.method === 'POST' && (grants[3] || grants[4])) {
          const data = z
            .object({ revision: z.string().min(1), epoch: z.number().int().nonnegative() })
            .strict()
            .parse(await body(request));
          return json(
            response,
            200,
            manager.controlApprovals(
              id,
              data.revision,
              data.epoch,
              grants[4] === 'pause' ? 'pause' : grants[4] === 'resume' ? 'resume' : 'revoke',
              grants[3],
            ),
          );
        }
        return json(response, 405, { error: '不支持的操作' });
      }
      const match =
        /^\/api\/sessions\/([^/]+)\/(events|records|usage|todos|approval-audit|approval-policy|messages|interrupt-next|turn-warning|begin|stop|answer|takeover-question|detach|attach|close|open|settings|replace-workspace|maintenance|compact|loops|loop-stop|reset|im-entry|relay|relay-models)$/.exec(
          path,
        );
      if (match) {
        const id = match[1]!;
        if (!manager.store.get(id)) return json(response, 404, { error: '会话不存在' });
        const action = match[2];
        if (action === 'relay-models' && request.method === 'GET') {
          const agent = agentKindSchema.parse(
            new URL(request.url!, 'http://localhost').searchParams.get('agent'),
          );
          return json(response, 200, {
            models: await manager.relay.models(id, agent),
            approvalModes: approvalModes(agent),
            carriedExecutionPolicy: manager.store.get(id)?.executionPolicy,
            defaultApprovalPolicy: selectedApprovalPolicy({ agent }),
          });
        }
        if (action === 'relay') {
          if (request.method === 'GET') return json(response, 200, manager.relay.view(id));
          if (request.method === 'POST') {
            const raw = await body(request);
            const op = z
              .object({
                action: z.enum([
                  'switch-draft',
                  'prepare',
                  'confirm',
                  'cancel',
                  'retry-input',
                  'acknowledge-input',
                  'resume-queue',
                  'retry-queue',
                  'dismiss-queue',
                ]),
              })
              .passthrough()
              .parse(raw);
            if (op.action === 'switch-draft') {
              const input = z
                .object({
                  action: z.literal('switch-draft'),
                  agent: agentKindSchema,
                  stageId: z.string().uuid(),
                  revision: z.number().int().min(0),
                })
                .strict()
                .parse(raw);
              await manager.relay.switchDraft(id, input.agent, input.stageId, input.revision);
              return json(response, 200, { agent: input.agent });
            }
            if (op.action === 'prepare') {
              const { action: _action, ...input } = op;
              return json(response, 202, { stage: await manager.relay.prepare(id, input) });
            }
            const input = z
              .object({
                action: z.string(),
                stageId: z.string().uuid(),
                acceptFacts: z.boolean().default(false),
              })
              .strict()
              .parse(raw);
            if (op.action === 'confirm')
              return json(response, 200, {
                stage: await manager.relay.confirm(id, input.stageId, input.acceptFacts),
              });
            if (op.action === 'cancel') manager.relay.cancel(id, input.stageId);
            else if (op.action.endsWith('-queue'))
              manager.relay.resolveQueue(
                id,
                input.stageId,
                op.action === 'resume-queue'
                  ? 'resume'
                  : op.action === 'retry-queue'
                    ? 'retry'
                    : 'dismiss',
              );
            else
              manager.relay.resolveInput(
                id,
                input.stageId,
                op.action === 'retry-input' ? 'retry' : 'acknowledge',
              );
            return json(response, 200, manager.relay.view(id));
          }
        }
        if (request.method === 'GET' && action === 'usage') {
          const params = new URL(request.url!, 'http://localhost').searchParams;
          const query = z
            .object({
              before: z.coerce.number().int().positive().optional(),
              limit: z.coerce.number().int().min(1).max(50).default(20),
            })
            .parse(Object.fromEntries(params));
          const page = manager.store.usage.list(id, query.before, query.limit);
          return json(response, 200, {
            tokenInformation: manager.usageInformation(id, true)!,
            ...page,
            runs: page.runs.map((run) => ({
              ...run,
              information: run.value ? usageBreakdown(run.value, run.agent) : undefined,
            })),
          });
        }
        if (request.method === 'GET' && action === 'todos') {
          const params = new URL(request.url!, 'http://localhost').searchParams,
            query = z
              .object({
                limit: z.coerce.number().int().min(1).max(50).default(10),
                before: z.coerce.number().int().positive().optional(),
              })
              .parse(Object.fromEntries(params));
          const supported = manager.agentPlansSupported(id);
          return json(response, 200, {
            supported,
            ...(supported
              ? agentPlans(manager.store, manager.store.get(id)!, query)
              : { plans: [] }),
          });
        }
        if (action === 'im-entry') {
          const session = manager.store.get(id)!;
          if (request.method === 'GET')
            return json(response, 200, {
              entry: session.imEntry,
              revision: manager.maintenanceInfo(id).revision,
            });
          if (request.method === 'POST') {
            const input = z
              .object({ revision: z.string().min(1), confirmedUnknown: z.boolean().default(false) })
              .strict()
              .parse(await body(request));
            return json(
              response,
              200,
              await manager.publishTaskEntry(id, input.revision, input.confirmedUnknown),
            );
          }
        }
        if (action === 'reset') {
          if (request.method === 'GET') return json(response, 200, manager.resetInfo(id));
          if (request.method === 'POST') {
            const data = z
              .object({ revision: z.string().min(1) })
              .strict()
              .parse(await body(request));
            return json(response, 201, await manager.resetSession(id, data.revision));
          }
        }
        if (action === 'approval-audit' && request.method === 'GET')
          return json(response, 200, {
            items: manager.store.approvals.records(id),
            metrics: manager.store.approvals.metrics(id),
          });
        if (action === 'approval-policy') {
          if (request.method === 'GET') {
            const load =
              new URL(request.url!, 'http://localhost').searchParams.get('refresh') === '1';
            return json(
              response,
              200,
              load ? await manager.loadNativeApprovalModes(id) : manager.approvalPolicyInfo(id),
            );
          }
          if (request.method === 'POST') {
            const data = z
              .object({
                mode: z.string().min(1).max(80).optional(),
                executionPolicy: executionPolicySchema.optional(),
                futureTurns: z
                  .object({
                    requestId: z.string().uuid(),
                    preset: z.enum(['risk', 'ask', 'quiet']),
                  })
                  .strict()
                  .optional(),
                frameworkMode: z.enum(['risk-based', 'manual', 'native']).optional(),
                revision: z.string().min(1),
                revoke: z.boolean().default(false),
              })
              .strict()
              .parse(await body(request));
            if (data.futureTurns) {
              if (data.mode || data.frameworkMode || data.revoke || data.executionPolicy)
                throw Error('后续轮次设置必须单独提交');
              return json(
                response,
                200,
                await manager.setFutureTurnPolicy(
                  id,
                  data.futureTurns.requestId,
                  data.futureTurns.preset,
                  data.revision,
                ),
              );
            }
            if (data.executionPolicy) {
              if (data.mode || data.frameworkMode || data.revoke)
                throw Error('请单独提交执行策略，不能与旧审批设置混用');
              return json(
                response,
                200,
                await manager.setExecutionPolicy(id, data.executionPolicy, data.revision),
              );
            }
            if (!data.mode) throw Error('缺少审批或执行策略');
            return json(
              response,
              200,
              await manager.setApprovalPolicy(
                id,
                data.mode,
                data.revision,
                data.revoke,
                data.frameworkMode,
              ),
            );
          }
        }
        if (request.method === 'GET' && action === 'records') {
          const params = new URL(request.url!, 'http://localhost').searchParams;
          const query = z
            .object({
              kind: z.enum(['approvals', 'tools']).default('approvals'),
              before: z.coerce.number().int().positive().optional(),
              limit: z.coerce.number().int().min(1).max(50).default(30),
              q: z.string().max(200).default(''),
            })
            .parse(Object.fromEntries(params));
          const policy = manager.approvalPolicyInfo(id);
          return json(response, 200, {
            approvalStatus: {
              paused: policy.automation.paused,
              label: policy.executionPolicy
                ? policy.executionLabel
                : policy.frameworkModes.find((m) => m.id === policy.frameworkMode)?.label,
              grantCount: policy.grants.length,
              network: policy.nativeState?.networkAccess,
              sandbox: policy.nativeState?.sandbox,
            },
            ...executionRecords(
              manager.store,
              id,
              query,
              manager.interactions(),
              manager.usageSession(id),
              manager.usageInformation(id),
            ),
          });
        }
        if (request.method === 'GET' && action === 'maintenance')
          return json(response, 200, manager.maintenanceInfo(id));
        if (request.method === 'GET' && action === 'loops')
          return json(response, 200, await manager.loopInfo(id));
        if (request.method === 'GET' && action === 'settings') {
          await manager.settings.load(id);
          const session = manager.store.get(id)!;
          return json(response, 200, {
            settings: session.settings,
            revision: session.settingsRevision ?? 0,
            capabilities: manager.settings.snapshot(id),
          });
        }
        if (request.method === 'GET' && action === 'events')
          return json(response, 200, manager.reports.history(id));
        if (request.method === 'POST') {
          if (action === 'compact') {
            const data = z
              .object({ revision: z.string().min(1) })
              .strict()
              .parse(await body(request));
            if (data.revision !== manager.maintenanceInfo(id).revision)
              throw new Error('会话状态已变化，请重新打开压缩面板。');
            return json(response, 202, manager.startCompaction(id));
          }
          if (action === 'loop-stop') {
            const data = z
              .object({ loopId: z.string().min(1).max(300), revision: z.string().min(1) })
              .strict()
              .parse(await body(request));
            if (data.revision !== manager.maintenanceInfo(id).revision)
              throw new Error('会话状态已变化，请刷新循环列表。');
            await manager.stopLoop(id, data.loopId);
            return json(response, 200, { ok: true });
          }
          if (action === 'replace-workspace') {
            const data = z
              .object({ workspace: z.string().min(1).max(4096) })
              .strict()
              .parse(await body(request));
            return json(response, 201, manager.replaceMainWorkspace(id, data.workspace));
          }
          if (action === 'settings') {
            const data = z
              .object({ settings: agentSettingsSchema, revision: z.number().int().min(0) })
              .strict()
              .parse(await body(request));
            manager.settings.save(id, data.settings, data.revision);
          } else if (action === 'turn-warning') {
            const data = z
              .object({ warningId: z.string().uuid(), action: z.enum(['extend', 'stop']) })
              .strict()
              .parse(await body(request));
            manager.handleTurnWarning(id, data.warningId, data.action);
          } else if (action === 'interrupt-next') {
            const data = z
              .object({ runningId: z.string().uuid(), jobId: z.string().uuid() })
              .strict()
              .parse(await body(request));
            manager.interruptAndContinue(id, data.runningId, data.jobId);
          } else if (action === 'messages') {
            const data = z
              .object({
                text: z.string(),
                key: z.string().uuid().optional(),
                reviewRevision: z.number().int().positive().optional(),
                inputVersion: z.string().max(1024).optional(),
              })
              .parse(await body(request));
            const receipt = data.key && 'web:' + id + ':' + data.key;
            const prior = receipt
              ? manager.store.continuityGet<string>('receipt', receipt)
              : undefined;
            const digest = createHash('sha256').update(data.text).digest('hex');
            if (prior && prior !== digest) throw Error('相同请求标识不能用于不同的内容。');
            if (!prior) {
              if (data.inputVersion !== undefined) {
                const session = manager.store.get(id);
                const task = manager.store.taskRecord(session?.taskId ?? id);
                if (!session || inputVersion(session, task) !== data.inputVersion)
                  throw Error('任务或交付版本已变化，草稿已保留。请核对后重新发送。');
                if (
                  session.status === 'waiting' ||
                  manager
                    .interactions()
                    .some(
                      (r) =>
                        r.sessionId === id &&
                        (r.expiresAt === undefined || r.expiresAt > Date.now()),
                    )
                )
                  throw Error('请先在卡片上处理审批或回答问题，草稿已保留。');
                if (
                  ['closed', 'detached'].includes(session.status) ||
                  task?.state === 'paused' ||
                  task?.state === 'cancelled'
                )
                  throw Error('当前任务不能发送，请核对任务状态。');
              }
              if (data.reviewRevision !== undefined) {
                const session = manager.store.get(id);
                const task = manager.store.taskRecord(session?.taskId ?? id);
                if (
                  !session ||
                  !task ||
                  !needsUserAcceptance(task) ||
                  task.sessionId !== id ||
                  task.revision !== data.reviewRevision ||
                  !task.result ||
                  session.status !== 'idle' ||
                  session.operation
                )
                  throw Error('交付或任务状态已变化，请重新核对后再返工。');
                if (!data.text.trim() || isTaskFollowUp(data.text))
                  throw Error('请直接填写返工要求。');
              }
              manager.submit(id, data.text, data.key);
              if (receipt) manager.store.continuitySave('receipt', receipt, digest);
              manager.continuity.record(id, '工作台', '已提交要求');
            }
            if (data.inputVersion !== undefined) {
              const taskId = manager.store.get(id)?.taskId;
              const queued =
                !!taskId &&
                !!data.key &&
                manager.store
                  .taskJobs('pending')
                  .some((j) => j.taskId === taskId && j.key === taskId + ':user:' + data.key);
              return json(response, 200, { ok: true, queued });
            }
          } else if (action === 'begin') manager.startInitial(id);
          else if (action === 'stop') manager.stop(id);
          else if (action === 'close') manager.closeSession(id);
          else if (action === 'open') manager.openSession(id);
          else if (action === 'takeover-question') {
            const data = z.object({ id: z.string().uuid() }).parse(await body(request));
            manager.questions.takeover(id, data.id);
          } else if (action === 'answer') {
            const data = z
              .object({ id: z.string(), answer: answerSchema })
              .parse(await body(request));
            manager.answer(id, data.id, data.answer);
          } else if (action === 'detach') return json(response, 200, manager.detach(id));
          else if (action === 'attach') manager.attach(id);
          else return json(response, 405, { error: 'Method not allowed' });
          return json(response, 200, { ok: true });
        }
      }
      json(response, 404, { error: 'Not found' });
    })().catch((error) => {
      if (!response.headersSent) json(response, 400, { error: errorMessage(error) });
      else response.end();
    });
  });
  server.requestTimeout = 30_000;
  server.headersTimeout = 15_000;
  return server;
}
