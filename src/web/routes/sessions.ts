import { createHash } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import { extname, join, resolve } from 'node:path';
import { z } from 'zod';
import { agentKindSchema } from '../../core/agent-kind.js';
import { agentPlans } from '../../core/agent-plans.js';
import { canonicalReviewer, executionPolicySchema } from '../../core/execution-policy.js';
import { executionRecords } from '../../core/execution-records.js';
import { sessionAttachments } from '../../core/session-attachments.js';
import { dashboardInstructionsSchema } from '../../core/session-instructions.js';
import { agentSettingsSchema } from '../../core/session-settings.js';
import { sessionWorkspace } from '../../core/session-workspace.js';
import { inputVersion } from '../../core/task-catalog.js';
import { isTaskFollowUp, needsUserAcceptance } from '../../core/task-model.js';
import { queueActionSchema } from '../../core/task-queue.js';
import type { LocalAttachment } from '../../core/types.js';
import { usageBreakdown } from '../../core/token-usage.js';
import {
  extractLocalFileLinks,
  extractSessionEventLinks,
  inspectSessionFile,
  isSensitiveWorkspacePath,
  openSessionFileStream,
  type SessionFileOptions,
} from '../../core/workspace-document.js';
import { listWorkspaceFiles, searchWorkspaceFiles } from '../../core/workspace-files.js';
import { body, json, optionalBody, rawBody, type RouteContext } from '../http.js';

const answerSchema = z.union([
  z
    .object({
      allow: z.boolean(),
      scope: z.enum(['once', 'session', 'auto', 'class', 'directory']).optional(),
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

export async function handleSessionRoutes(ctx: RouteContext): Promise<boolean> {
  const { manager, path, method, request, response, url } = ctx;
  if (!path.startsWith('/api/sessions')) return false;
  const reportNoticeMatch =
    /^\/api\/sessions\/([0-9a-f-]{36})\/reports\/([0-9a-f-]{36})\/notifications$/.exec(path);
  if (reportNoticeMatch && method === 'POST') {
    z.object({})
      .strict()
      .parse(await body(request));
    return json(response, 202, {
      report: manager.reports.queueNotifications(reportNoticeMatch[1]!, reportNoticeMatch[2]!),
    });
  }
  const reportDocumentMatch =
    /^\/api\/sessions\/([0-9a-f-]{36})\/reports\/([0-9a-f-]{36})\/document$/.exec(path);
  if (reportDocumentMatch && method === 'GET') {
    return json(
      response,
      200,
      manager.reports.document(reportDocumentMatch[1]!, reportDocumentMatch[2]!),
    );
  }
  const receivedReportsMatch = /^\/api\/sessions\/([0-9a-f-]{36})\/reports\/received$/.exec(path);
  if (receivedReportsMatch && method === 'GET') {
    const id = receivedReportsMatch[1]!;
    if (!manager.store.get(id)) return json(response, 404, { error: '会话不存在' });
    return json(response, 200, {
      handoffs: manager.reports
        .history(id)
        .flatMap((e) => ('handoff' in e ? [{ ...e.handoff, at: e.at }] : [])),
    });
  }
  const transcriptMatch = /^\/api\/sessions\/([0-9a-f-]{36})\/transcript$/.exec(path);
  if (transcriptMatch && method === 'GET') {
    const id = transcriptMatch[1]!,
      query = url.searchParams;
    if (!manager.store.get(id)) return json(response, 404, { error: '会话不存在' });
    const before = query.has('before')
      ? z.coerce.number().int().positive().parse(query.get('before'))
      : undefined;
    const stageId = query.has('stage') ? z.uuid().parse(query.get('stage')) : undefined;
    if (stageId && manager.store.stages.get(stageId)?.sessionId !== id)
      return json(response, 404, { error: '执行阶段不属于本会话' });
    const delta =
      before === undefined && query.has('after')
        ? {
            after: z.coerce.number().int().positive().parse(query.get('after')),
            updatedAfter: query.has('updatedAfter')
              ? z.coerce.number().int().nonnegative().parse(query.get('updatedAfter'))
              : undefined,
            minId: query.has('minId')
              ? z.coerce.number().int().positive().parse(query.get('minId'))
              : undefined,
          }
        : undefined;
    const rows = manager.store.transcriptEvents(id, before, 120, stageId, delta),
      events = delta ? rows : rows.slice(0, 120).reverse();
    return json(response, 200, {
      events,
      maxAt: Math.max(0, ...events.map((e) => e.at)),
      nextBefore: !delta && rows.length > 120 ? events[0]?.id : undefined,
      coverage:
        '框架实际提交的输入、公开回复和工具事件；原生未暴露的内部上下文不在此列，旧轮次可能缺少输入快照。',
    });
  }
  const reportMatch = /^\/api\/sessions\/([0-9a-f-]{36})\/reports$/.exec(path);
  if (reportMatch) {
    const id = reportMatch[1]!;
    if (!manager.store.get(id)) return json(response, 404, { error: '会话不存在' });
    if (method === 'GET') {
      const query = url.searchParams,
        before = query.get('before');
      return json(response, 200, {
        reports: manager.store.reports.list(
          id,
          20,
          before ? z.coerce.number().int().positive().parse(before) : undefined,
        ),
      });
    }
    if (method === 'POST') {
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
  const sessionChildMatch = /^\/api\/sessions\/([0-9a-f-]{36})\/children$/.exec(path);
  if (sessionChildMatch && method === 'POST')
    return json(
      response,
      201,
      await manager.createChildSession(sessionChildMatch[1]!, await body(request)),
    );
  const documentMatch = /^\/api\/sessions\/([^/]+)\/workspace-document(\/raw)?$/.exec(path);
  if (documentMatch && method === 'GET') {
    return serveWorkspaceDocument(ctx, documentMatch[1]!, !!documentMatch[2]);
  }
  if (method === 'POST' && path === '/api/sessions') {
    const data = z
      .object({
        agent: agentKindSchema,
        workspace: z.string(),
        instructions: dashboardInstructionsSchema.optional(),
      })
      .strict()
      .parse(await body(request));
    const workspace = sessionWorkspace(data.workspace, manager.config.workspaces);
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
    if (grants[2] === 'approval-grants' && method === 'GET') {
      const {
        automation,
        grants: items,
        revision,
        releasePending,
      } = manager.approvalPolicyInfo(id);
      return json(response, 200, { automation, items, revision, releasePending });
    }
    if (method === 'POST' && (grants[3] || grants[4])) {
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
    /^\/api\/sessions\/([^/]+)\/(events|live-stream|records|usage|todos|approval-audit|approval-policy|files|attachments|plan-mode|messages?|queue|interrupt-next|turn-warning|begin|stop|answer|takeover-question|detach|attach|close|open|settings|replace-workspace|maintenance|compact|loops|loop-stop|reset|im-entry|relay|relay-models)$/.exec(
      path,
    );
  if (match) {
    const id = match[1]!;
    const session = manager.store.get(id);
    if (!session) return json(response, 404, { error: '会话不存在' });
    const action = match[2];
    if (method === 'GET' && action === 'files') {
      const requested = Number(url.searchParams.get('limit') ?? 30);
      const limit = Number.isFinite(requested)
        ? Math.min(100, Math.max(1, Math.trunc(requested)))
        : 30;
      const { files, truncated } = await listWorkspaceFiles(session.workspace);
      return json(response, 200, {
        files: searchWorkspaceFiles(files, url.searchParams.get('q') ?? '', limit),
        truncated,
      });
    }
    if (method === 'POST' && action === 'attachments') return uploadAttachment(ctx, id);
    if (method === 'POST' && action === 'plan-mode') {
      const data = z
        .object({ enabled: z.boolean() })
        .strict()
        .parse(await body(request));
      return json(response, 200, await manager.setPlanMode(id, data.enabled));
    }
    if (method === 'GET' && action === 'live-stream')
      return json(response, 200, { stream: manager.liveStream(id) ?? null });
    if (action === 'relay-models' && method === 'GET') {
      const agent = agentKindSchema.parse(url.searchParams.get('agent'));
      return json(response, 200, await manager.relay.targetPreview(id, agent));
    }
    if (action === 'relay') return handleRelay(ctx, id);
    if (method === 'GET' && action === 'usage') {
      const params = url.searchParams;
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
    if (method === 'GET' && action === 'todos') {
      const params = url.searchParams,
        query = z
          .object({
            limit: z.coerce.number().int().min(1).max(50).default(10),
            before: z.coerce.number().int().positive().optional(),
          })
          .parse(Object.fromEntries(params));
      const supported = manager.agentPlansSupported(id);
      return json(response, 200, {
        supported,
        ...(supported ? agentPlans(manager.store, manager.store.get(id)!, query) : { plans: [] }),
      });
    }
    if (action === 'im-entry') {
      const session = manager.store.get(id)!;
      if (method === 'GET')
        return json(response, 200, {
          entry: session.imEntry,
          revision: manager.maintenanceInfo(id).revision,
        });
      if (method === 'POST') {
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
      if (method === 'GET') return json(response, 200, manager.resetInfo(id));
      if (method === 'POST') {
        const data = z
          .object({ revision: z.string().min(1) })
          .strict()
          .parse(await body(request));
        return json(response, 201, await manager.resetSession(id, data.revision));
      }
    }
    if (action === 'approval-audit' && method === 'GET')
      return json(response, 200, {
        items: manager.store.approvals.records(id),
        metrics: manager.store.approvals.metrics(id),
      });
    if (action === 'approval-policy') return handleApprovalPolicy(ctx, id);
    if (method === 'GET' && action === 'records') {
      const params = url.searchParams;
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
    if (method === 'GET' && action === 'maintenance')
      return json(response, 200, manager.maintenanceInfo(id));
    if (method === 'GET' && action === 'loops')
      return json(response, 200, await manager.loopInfo(id));
    if (method === 'GET' && action === 'settings') {
      const task = manager.tasks.forSession(id);
      const refreshModels =
        task?.failure?.kind === 'model' && ['blocked', 'paused'].includes(task.state);
      await manager.settings.load(id, refreshModels);
      const session = manager.store.get(id)!;
      return json(response, 200, {
        settings: session.settings,
        pendingSettings: session.pendingSettings,
        settingsQueueResult: session.settingsQueueResult,
        revision: session.settingsRevision ?? 0,
        capabilities: manager.settings.snapshot(id),
      });
    }
    if (method === 'GET' && action === 'events')
      return json(response, 200, manager.reports.history(id));
    if (method === 'POST') {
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
        const { session, queued } = manager.settings.save(id, data.settings, data.revision);
        return json(response, 200, { ...session, queued });
      } else if (action === 'turn-warning') {
        const data = z
          .object({ warningId: z.string().uuid(), action: z.enum(['extend', 'stop']) })
          .strict()
          .parse(await body(request));
        manager.handleTurnWarning(id, data.warningId, data.action);
      } else if (action === 'queue') {
        const change = queueActionSchema.parse(await body(request));
        if (manager.relay.locked(id)) throw Error('当前会话正在接力，请稍后调整队列。');
        return json(response, 200, manager.tasks.queueAction(id, change));
      } else if (action === 'interrupt-next') {
        const data = z
          .object({
            runningId: z.string().uuid(),
            jobId: z.string().uuid(),
            revision: z.number().int().nonnegative().optional(),
          })
          .strict()
          .parse(await body(request));
        manager.interruptAndContinue(id, data.runningId, data.jobId, data.revision);
      } else if (action === 'messages' || action === 'message') {
        return submitMessage(ctx, id);
      } else if (action === 'begin') manager.startInitial(id);
      else if (action === 'stop') manager.stop(id);
      else if (action === 'close') {
        const data = z
          .object({ cascade: z.boolean().optional() })
          .strict()
          .parse(await optionalBody(request));
        if (data.cascade) return json(response, 200, manager.closeSessionTree(id));
        manager.closeSession(id);
      } else if (action === 'open') manager.openSession(id);
      else if (action === 'takeover-question') {
        const data = z.object({ id: z.string().uuid() }).parse(await body(request));
        manager.questions.takeover(id, data.id);
      } else if (action === 'answer') {
        const data = z.object({ id: z.string(), answer: answerSchema }).parse(await body(request));
        manager.answer(id, data.id, data.answer);
      } else if (action === 'detach') return json(response, 200, manager.detach(id));
      else if (action === 'attach') manager.attach(id);
      else return json(response, 405, { error: 'Method not allowed' });
      return json(response, 200, { ok: true });
    }
  }

  return false;
}

async function serveWorkspaceDocument(
  { manager, url, request, response }: RouteContext,
  id: string,
  raw: boolean,
): Promise<boolean> {
  const session = manager.store.get(id);
  if (!session) return json(response, 404, { error: '会话不存在' });
  const params = url.searchParams;
  const stageId = params.get('stageId'),
    stage = stageId ? manager.store.stages.get(stageId) : undefined;
  if (stageId && (!stage || stage.sessionId !== session.id))
    return json(response, 403, { error: '执行阶段不属于此会话' });
  const referencedLinks = new Set<string>();
  let eventWorkspace: string | undefined;
  const rawEventId = params.get('eventId');
  if (rawEventId) {
    const eventId = z.coerce.number().int().positive().parse(rawEventId);
    const event = manager.store.eventById(session.id, eventId);
    if (!event) return json(response, 404, { error: '消息记录不属于此会话' });
    for (const link of extractSessionEventLinks(event)) referencedLinks.add(link);
    if (!stage && event.stageId) {
      const eventStage = manager.store.stages.get(event.stageId);
      if (eventStage?.sessionId === session.id) eventWorkspace = eventStage.workspace;
    }
  }
  const rawReportId = params.get('reportId');
  if (rawReportId) {
    const reportId = z.string().uuid().parse(rawReportId);
    const report = manager.reports.document(session.id, reportId);
    for (const link of extractLocalFileLinks(report.content)) referencedLinks.add(link);
  }
  const attachmentPaths = sessionAttachments(manager.store, session.id)
    .map((entry) => entry.file?.path)
    .filter((value): value is string => !!value);
  const options: SessionFileOptions = {
    workspace: stage?.workspace ?? eventWorkspace ?? session.workspace,
    path: params.get('path') ?? '',
    basePath: params.get('basePath') || undefined,
    referencedLinks,
    attachmentPaths,
    attachmentsRoot: resolve(manager.store.dataDir, 'attachments'),
  };
  if (!raw) {
    return json(response, 200, await inspectSessionFile(options));
  }
  const opened = await openSessionFileStream(options);
  const download = params.get('download') === '1';
  const inline = !download && !!opened.inlineMime;
  const asciiFallback =
    opened.filename.replace(/[\x00-\x1f\x7f"\\;/]/g, '_').replace(/[^\x20-\x7e]/g, '_') ||
    'download';
  const encodedName = encodeURIComponent(opened.filename).replace(
    /['()*]/g,
    (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase(),
  );
  const headers: Record<string, string | number> = {
    'Content-Type': inline ? opened.inlineMime! : 'application/octet-stream',
    'Content-Disposition': `${inline ? 'inline' : 'attachment'}; filename="${asciiFallback}"; filename*=UTF-8''${encodedName}`,
    'Content-Security-Policy': "default-src 'none'; sandbox",
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': 'no-store',
    'Accept-Ranges': 'bytes',
  };
  const rangeHeader = request.headers.range;
  let start = 0;
  let end = opened.size - 1;
  let status = 200;
  if (rangeHeader && opened.size > 0) {
    const rangeMatch = /^bytes=(\d*)-(\d*)$/.exec(rangeHeader.trim());
    if (!rangeMatch || (!rangeMatch[1] && !rangeMatch[2])) {
      await opened.handle.close();
      response.writeHead(416, { ...headers, 'Content-Range': `bytes */${opened.size}` });
      response.end();
      return true;
    }
    if (!rangeMatch[1]) {
      const suffix = Number(rangeMatch[2]);
      if (!Number.isSafeInteger(suffix) || suffix <= 0) {
        await opened.handle.close();
        response.writeHead(416, { ...headers, 'Content-Range': `bytes */${opened.size}` });
        response.end();
        return true;
      }
      start = Math.max(0, opened.size - suffix);
      end = opened.size - 1;
    } else {
      start = Number(rangeMatch[1]);
      end = rangeMatch[2] ? Math.min(opened.size - 1, Number(rangeMatch[2])) : opened.size - 1;
    }
    if (
      !Number.isSafeInteger(start) ||
      !Number.isSafeInteger(end) ||
      start < 0 ||
      start > end ||
      start >= opened.size
    ) {
      await opened.handle.close();
      response.writeHead(416, { ...headers, 'Content-Range': `bytes */${opened.size}` });
      response.end();
      return true;
    }
    status = 206;
    headers['Content-Range'] = `bytes ${start}-${end}/${opened.size}`;
  }
  if (opened.size === 0) {
    await opened.handle.close();
    response.writeHead(200, { ...headers, 'Content-Length': 0 });
    response.end();
    return true;
  }
  headers['Content-Length'] = end - start + 1;
  response.writeHead(status, headers);
  const stream = opened.handle.createReadStream({ start, end, autoClose: true });
  response.on('close', () => {
    if (!stream.destroyed) stream.destroy();
  });
  stream.on('error', () => {
    if (!response.writableEnded) response.end();
  });
  stream.pipe(response);
  return true;
}

async function handleRelay(
  { manager, method, request, response }: RouteContext,
  id: string,
): Promise<boolean> {
  if (method === 'GET') return json(response, 200, manager.relay.view(id));
  if (method === 'POST') {
    const raw = await body(request);
    const op = z
      .object({
        action: z.enum([
          'switch-draft',
          'prepare',
          'confirm',
          'cancel',
          'retry-report',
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
    else if (op.action === 'retry-report') manager.relay.retryReport(id, input.stageId);
    else if (op.action.endsWith('-queue'))
      manager.relay.resolveQueue(
        id,
        input.stageId,
        op.action === 'resume-queue' ? 'resume' : op.action === 'retry-queue' ? 'retry' : 'dismiss',
      );
    else
      manager.relay.resolveInput(
        id,
        input.stageId,
        op.action === 'retry-input' ? 'retry' : 'acknowledge',
      );
    return json(response, 200, manager.relay.view(id));
  }
  return false;
}

async function handleApprovalPolicy(
  { manager, method, url, request, response }: RouteContext,
  id: string,
): Promise<boolean> {
  if (method === 'GET') {
    const load = url.searchParams.get('refresh');
    const policy =
      load === '1'
        ? await manager.loadNativeApprovalModes(id)
        : load === 'execution'
          ? await manager.loadExecutionCapabilities(id)
          : manager.approvalPolicyInfo(id);
    const live = policy.nativeState;
    // Only count prompts that actually reached tab-ai after confirmation.
    // The native reviewer does not report its total number of decisions.
    const nativeReviewPromptCount =
      policy.executionPolicy?.preset === 'native-auto' &&
      live?.verification === 'native-reported' &&
      live.policy === 'on-request' &&
      canonicalReviewer(live.reviewer) === 'auto_review'
        ? manager.store.approvals.promptCounts(id, live.at).reduce((sum, row) => sum + row.count, 0)
        : undefined;
    return json(response, 200, {
      ...policy,
      promptCounts: manager.store.approvals.promptCounts(id),
      nativeReviewPromptCount,
    });
  }
  if (method === 'POST') {
    const data = z
      .object({
        mode: z.string().min(1).max(80).optional(),
        executionPolicy: executionPolicySchema.optional(),
        futureTurns: z
          .object({
            requestId: z.string().uuid(),
            preset: z.enum(['native-auto', 'risk', 'ask', 'quiet']),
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
  return false;
}

const uploadTypes = new Map([
  ['image/png', 'png'],
  ['image/jpeg', 'jpg'],
  ['image/gif', 'gif'],
  ['image/webp', 'webp'],
  ['image/avif', 'avif'],
  ['application/json', 'json'],
  ['application/xml', 'xml'],
  ['application/x-yaml', 'yaml'],
  ['application/javascript', 'js'],
  ['application/pdf', 'pdf'],
  ['text/markdown', 'md'],
  ['text/csv', 'csv'],
  ['text/javascript', 'js'],
]);
const uploadExtension =
  /^\.(txt|md|log|json|yaml|yml|csv|ts|tsx|js|jsx|py|sh|diff|patch|png|jpg|jpeg|gif|webp|avif|pdf)$/i;

function uploadName(header: string, fallback: string): string {
  let decoded = header;
  try {
    decoded = decodeURIComponent(header);
  } catch {
    // A literal percent in an otherwise valid filename need not be encoded.
  }
  const name = decoded
    .split(/[\\/]/)
    .pop()!
    .replace(/[\p{Cc}\u2028\u2029]/gu, '')
    .replace(/\.{2,}/g, '.')
    .trim()
    .replace(/[. ]+$/, '');
  if (!name) return fallback;
  // Reserve room for the UUID prefix within a 255-byte filesystem component.
  const extension = extname(name);
  const suffix = extension.length <= 16 ? extension : '';
  let stem = '';
  for (const char of name.slice(0, name.length - suffix.length)) {
    const candidate = stem + char + suffix;
    if (candidate.length > 120 || Buffer.byteLength(candidate) > 218) break;
    stem += char;
  }
  return (stem + suffix).replace(/\.{2,}/g, '.') || fallback;
}

async function uploadAttachment({ manager, request, response }: RouteContext, id: string) {
  const buf = await rawBody(request, 10 * 1024 * 1024);
  if (!buf.length) return json(response, 400, { error: '附件不能为空' });
  const mime = String(request.headers['content-type'] ?? 'application/octet-stream')
    .split(';')[0]!
    .trim()
    .toLowerCase();
  const key = crypto.randomUUID();
  const extension = uploadTypes.get(mime) ?? (mime.startsWith('text/') ? 'txt' : undefined);
  const name = uploadName(
    String(request.headers['x-file-name'] ?? ''),
    `pasted-${key.slice(0, 8)}.${extension ?? 'bin'}`,
  );
  if (isSensitiveWorkspacePath(name)) return json(response, 400, { error: '不允许上传敏感文件名' });
  if (
    (!extension && !uploadExtension.test(extname(name))) ||
    /\.(exe|com|dll|msi|scr|bat|cmd|bin)$/i.test(name)
  )
    return json(response, 400, { error: '不支持的附件类型' });
  const directory = join(manager.store.dataDir, 'attachments', id);
  const path = join(directory, `${key}-${name}`);
  await mkdir(directory, { recursive: true });
  await writeFile(path, buf, { flag: 'wx', mode: 0o600 });
  const file: LocalAttachment = {
    messageId: `web-upload:${key}`,
    key,
    name,
    path,
    mime,
    size: buf.length,
  };
  manager.store.event(id, 'attachment', JSON.stringify(file));
  const kind = mime.startsWith('image/')
    ? 'image'
    : mime.startsWith('text/') || mime.includes('json')
      ? 'text'
      : 'file';
  return json(response, 201, { id: key, name, path, mime, size: buf.length, kind });
}

async function submitMessage(
  { manager, request, response }: RouteContext,
  id: string,
): Promise<boolean> {
  const data = z
    .object({
      text: z.string(),
      key: z.string().uuid().optional(),
      reviewRevision: z.number().int().positive().optional(),
      inputVersion: z.string().max(1024).optional(),
      steerRunId: z.string().uuid().optional(),
      attachmentIds: z.array(z.string().uuid()).max(10).optional(),
    })
    .parse(await body(request));
  if (data.steerRunId && (!data.key || !data.inputVersion || data.reviewRevision))
    throw Error('追加到当前轮需要消息标识和当前任务版本。');
  const receipt = data.key && 'web:' + id + ':' + data.key;
  const prior = receipt
    ? manager.store.continuityGet<string | { digest: string; state: 'unconfirmed' | 'steered' }>(
        'receipt',
        receipt,
      )
    : undefined;
  // Preserve existing text-only receipts and keep attachment receipts in a separate namespace.
  const digest = data.attachmentIds?.length
    ? 'attachments:' +
      createHash('sha256')
        .update(JSON.stringify([data.text, data.attachmentIds]))
        .digest('hex')
    : createHash('sha256').update(data.text).digest('hex');
  if (prior && (typeof prior === 'string' ? prior : prior.digest) !== digest)
    throw Error('相同请求标识不能用于不同的内容。');
  const unconfirmed = () =>
    json(response, 409, {
      unconfirmedSteer: true,
      error: '追加消息尚未确认送达，未自动排队。请先核对原生会话，避免重复发送。',
    });
  if (typeof prior === 'object' && prior.state === 'unconfirmed') return unconfirmed();
  let steered = typeof prior === 'object' && prior.state === 'steered';
  if (!prior) {
    const checkInput = () => {
      if (data.inputVersion === undefined) return;
      const session = manager.store.get(id);
      const task = manager.store.taskRecord(session?.taskId ?? id);
      if (!session || inputVersion(session, task) !== data.inputVersion)
        throw Error('任务或交付版本已变化，草稿已保留。请核对后重新发送。');
      if (
        session.status === 'waiting' ||
        manager
          .interactions()
          .some(
            (r) => r.sessionId === id && (r.expiresAt === undefined || r.expiresAt > Date.now()),
          )
      )
        throw Error('请先在卡片上处理审批或回答问题，草稿已保留。');
      if (
        ['closed', 'detached'].includes(session.status) ||
        task?.state === 'paused' ||
        task?.state === 'cancelled'
      )
        throw Error('当前任务不能发送，请核对任务状态。');
    };
    checkInput();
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
      if (!data.text.trim() || isTaskFollowUp(data.text)) throw Error('请直接填写返工要求。');
    }
    let prompt = data.text;
    if (data.attachmentIds?.length) {
      const entries = sessionAttachments(manager.store, id);
      const lines = data.attachmentIds.map((key) => {
        const file = entries.find((entry) => entry.file?.key === key)?.file;
        if (!file) throw Error('附件不存在或不属于此会话。');
        return `- ${file.name} (${file.size} bytes): ${file.path}`;
      });
      const intro = prompt.trim() ? prompt + '\n\n' : '请查看以下附带文件：\n';
      prompt = intro + '[附带文件]\n' + lines.join('\n');
    }
    if (data.steerRunId && receipt && data.key) {
      let attempted = false;
      try {
        steered = await manager.steerUser(id, data.steerRunId, prompt, data.key, () => {
          // Reserve the request before RPC, including across retries and restarts.
          manager.store.continuitySave('receipt', receipt, {
            digest,
            state: 'unconfirmed',
          });
          attempted = true;
        });
      } catch (error) {
        if (!attempted) throw error;
        return unconfirmed();
      }
      if (!steered) {
        // Only a definite non-delivery may fall back to the regular queue.
        if (attempted) manager.store.continuitySave('receipt', receipt, undefined);
        checkInput();
      }
    }
    if (!steered) manager.submit(id, prompt, data.key);
    if (receipt)
      manager.store.continuitySave(
        'receipt',
        receipt,
        steered ? { digest, state: 'steered' } : digest,
      );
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
    return json(response, 200, {
      ok: true,
      queued,
      ...(steered ? { steered: true } : {}),
    });
  }
  return json(response, 200, { ok: true });
}
