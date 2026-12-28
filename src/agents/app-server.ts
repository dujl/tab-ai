import { exposeLegacyAdapterFields } from '../core/adapter-state.js';
import { AGENT_DESCRIPTORS } from './registry.js';
import { presetLabels } from '../web/public/approval-labels.js';
import { nonLocalEnvironment, normalCommandKind } from '../core/approval-risk.js';
import { isModelVariantError } from '../core/task-failure.js';
import {
  canonicalReviewer,
  executionSandbox,
  verifyAppServerExecution,
} from '../core/execution-policy.js';
import { appServerApprovalModes, appServerExecutionCapabilities } from './approval-capabilities.js';
import { requestTurnPermissions } from './turn-permissions.js';
import { approvalEvidence } from './approval-evidence.js';
import { AppServerUsageHistory } from './app-server-usage-history.js';
import { appServerUsage } from './token-usage.js';
import { TASK_MCP_SERVER } from '../brand.js';
import { codexElicitation, elicitationEnvelope } from './codex-elicitation.js';
import { approvalChoices, approvalAction, isTurnScope } from '../core/approval-decisions.js';
import {
  approvalPolicyContext,
  nativeApprovalPolicy,
  nativeApprovalReviewer,
  selectedApprovalPolicy,
} from '../core/approval-policy.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { z } from 'zod';
import { RpcProcess, type RpcMessage } from './rpc.js';
import { createHash } from 'node:crypto';
import {
  appServerModelConfig,
  appServerModels,
  preflightAppServerModel,
  traeModelOverrides,
} from './app-server-models.js';
import {
  AgentPreflightError,
  getAdapterState,
  setAdapterState,
  errorMessage,
  type AgentAdapter,
  agentNames,
  type AgentModel,
  type AgentRun,
  type Session,
  type Interaction,
} from '../core/types.js';
import { agentEnvironment } from './environment.js';
import { approvalPresentation } from './approval.js';
import { codexTool } from './tool-events.js';
import { sameWorkspace } from '../core/session-workspace.js';
import { AppServerMaintenance } from './codex-maintenance.js';
import { channelInstructions, appServerInstructions } from '../core/channel-instructions.js';
import { prepareAppServerInstructions } from './codex-instructions.js';

const threadResult = z.object({
  thread: z.object({ id: z.string(), cwd: z.string().optional() }),
  approvalPolicy: z.unknown().optional(),
  approvalsReviewer: z.string().optional(),
  sandbox: z
    .object({
      type: z.string(),
      networkAccess: z.boolean().optional(),
      writableRoots: z.array(z.string()).optional(),
    })
    .passthrough()
    .optional(),
});
const itemEvent = z.object({
  item: z.object({ type: z.string(), text: z.string().optional() }).passthrough(),
});
const turnEvent = z.object({
  turn: z.object({
    id: z.string(),
    status: z.string(),
    error: z.object({ message: z.string() }).nullable().optional(),
  }),
});
const questions = z.object({
  questions: z.array(
    z.object({
      id: z.string(),
      question: z.string(),
      isSecret: z.boolean().optional(),
      isOther: z.boolean().optional(),
      options: z
        .array(z.object({ label: z.string(), description: z.string().optional() }))
        .nullable()
        .optional(),
    }),
  ),
});
const planUpdate = z.object({
  threadId: z.string(),
  turnId: z.string(),
  explanation: z.string().max(16000).nullish(),
  plan: z
    .array(
      z.object({
        step: z.string().min(1).max(8000),
        status: z.enum(['pending', 'inProgress', 'completed']),
      }),
    )
    .max(500),
});
const asyncQuestions = z.object({
  id: z.string().min(1),
  delivery: z.literal('async'),
  questions: z
    .array(z.object({ title: z.string().min(1), options: z.array(z.string().min(1)).nullish() }))
    .min(1),
});

export class AppServerAdapter implements AgentAdapter {
  private usageHistory: AppServerUsageHistory;
  historicalUsage(session: Session) {
    return this.usageHistory.read(session);
  }
  get supportsPlans() {
    return AGENT_DESCRIPTORS[this.provider].supports.plans;
  }
  readonly supportsWorkspaceSwitch = true;
  private maintenance: AppServerMaintenance;
  private warm = new Map<
    string,
    {
      rpc: RpcProcess;
      threadId: string;
      fingerprint: string;
      approvalContext?: Interaction['approvalContext'];
      nativePolicy?: Omit<z.infer<typeof threadResult>, 'thread'>;
      discard: (reason: string) => void;
    }
  >();
  private running = new Set<string>();
  private fingerprint(session: Session) {
    return JSON.stringify([
      session.nativeId,
      session.workspace,
      session.settings,
      session.approvalPolicy,
      session.approvalControl,
      session.executionPolicy,
      appServerInstructions(session, this.provider),
    ]);
  }
  async release(id: string, reason = '本会话临时授权运行实例已清除') {
    const worker = this.warm.get(id);
    this.warm.delete(id);
    if (worker) {
      try {
        worker.discard(reason);
      } finally {
        this.maintenance.detach(id, worker.rpc);
        await worker.rpc.close();
      }
    }
  }
  async close() {
    await Promise.all([...this.warm.keys()].map((id) => this.release(id)));
  }
  private live = new Map<string, { rpc: RpcProcess; threadId: string; turnId?: string }>();
  constructor(
    private provider: 'codex' | 'traecli',
    private command: string,
    private secretKeys: string[] = [],
    private maxIdleWorkers = 8,
  ) {
    this.maintenance = new AppServerMaintenance(command, secretKeys, provider);
    this.usageHistory = new AppServerUsageHistory(provider);
  }
  executionCapabilities(_session: Session, signal: AbortSignal) {
    return appServerExecutionCapabilities(this.command, signal, this.secretKeys);
  }
  approvalModes(_session: Session, signal: AbortSignal) {
    return appServerApprovalModes(this.command, signal, this.secretKeys);
  }
  async compact(session: Session, signal: AbortSignal) {
    await this.release(session.id);
    return this.maintenance.compact(session, signal);
  }
  loops(session: Session, signal: AbortSignal) {
    return this.maintenance.loops(session, signal);
  }
  stopLoop(session: Session, id: string, signal: AbortSignal) {
    return this.maintenance.stopLoop(session, id, signal);
  }
  async steer(session: Session, text: string, signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted();
    const live = this.live.get(session.id);
    if (!live?.turnId || live.threadId !== session.nativeId) return false;
    // An expected turn ID prevents input from landing in an unrelated turn.
    const expectedTurnId = live.turnId;
    let response: unknown;
    try {
      response = await live.rpc.request('turn/steer', {
        threadId: live.threadId,
        expectedTurnId,
        input: [{ type: 'text', text, text_elements: [] }],
      });
    } catch (error) {
      // Older servers may not implement steering (JSON-RPC method not found).
      if (error instanceof Error && 'rpcCode' in error && error.rpcCode === -32601) return false;
      throw error;
    }
    const result = z.object({ turnId: z.string() }).parse(response);
    if (result.turnId !== expectedTurnId) throw new Error('原生回答未确认提交到预期轮次');
    return true;
  }
  resumeCommand(session: Session): string[] {
    if (
      channelInstructions(session) &&
      getAdapterState(session, this.provider, 'developerInstructions') === undefined
    )
      throw new Error(
        '此历史会话尚未加载原生指令快照；请先在 tab-ai 完成一轮任务，再交回终端，以保留原生指令和通道背景。',
      );
    const policy = nativeApprovalPolicy(session);
    return [
      ...(session.nativeId ? [this.command, 'resume', session.nativeId] : [this.command]),
      '--cd',
      session.workspace,
      ...(policy ? ['-c', `approval_policy=${JSON.stringify(policy)}`] : []),
      ...(executionSandbox(session) ? ['--sandbox', executionSandbox(session)!] : []),
      ...(nativeApprovalReviewer(session)
        ? ['-c', `approvals_reviewer=${JSON.stringify(nativeApprovalReviewer(session))}`]
        : []),
      ...(session.settings ? ['--model', session.settings.model] : []),
      ...(this.provider === 'traecli' && session.settings?.provider
        ? ['-c', `model_provider=${JSON.stringify(session.settings.provider)}`]
        : []),
      ...(appServerInstructions(session, this.provider)
        ? [
            '-c',
            `developer_instructions=${JSON.stringify(appServerInstructions(session, this.provider))}`,
          ]
        : []),
      ...(this.provider === 'traecli'
        ? Object.entries(traeModelOverrides(session) ?? {}).flatMap(([key, value]) => [
            '-c',
            `${key}=${JSON.stringify(value)}`,
          ])
        : session.settings?.effort
          ? ['-c', `model_reasoning_effort=${JSON.stringify(session.settings.effort)}`]
          : []),
    ];
  }
  async models(session: Session, signal: AbortSignal): Promise<AgentModel[]> {
    signal.throwIfAborted();
    const rpc = new RpcProcess(
      this.command,
      ['app-server'],
      session.workspace,
      agentEnvironment(this.secretKeys),
    );
    const abort = () => {
      void rpc.close();
    };
    signal.addEventListener('abort', abort, { once: true });
    try {
      await rpc.request('initialize', {
        clientInfo: { name: 'tab-ai-settings', version: '0.4.0' },
      });
      rpc.write({ method: 'initialized' });
      return await appServerModels(rpc, this.provider, signal);
    } finally {
      signal.removeEventListener('abort', abort);
      await rpc.close();
    }
  }
  async executionConfig(session: Session, signal: AbortSignal) {
    signal.throwIfAborted();
    const rpc = new RpcProcess(
      this.command,
      ['app-server'],
      session.workspace,
      agentEnvironment(this.secretKeys),
    );
    const abort = () => {
      void rpc.close();
    };
    signal.addEventListener('abort', abort, { once: true });
    try {
      await rpc.request('initialize', {
        clientInfo: { name: 'tab-ai-diagnose', version: '0.4.0' },
      });
      rpc.write({ method: 'initialized' });
      const config = await appServerModelConfig(rpc, session);
      signal.throwIfAborted();
      return config;
    } finally {
      signal.removeEventListener('abort', abort);
      await rpc.close();
    }
  }
  async run({ session, text, hooks, signal, taskBridge }: AgentRun): Promise<void> {
    signal.throwIfAborted();
    if (this.running.has(session.id))
      throw Error(`此 ${agentNames[this.provider]} 会话已有执行轮次`);
    this.running.add(session.id);
    if (
      this.warm.has(session.id) &&
      this.warm.get(session.id)!.fingerprint !== this.fingerprint(session)
    )
      await this.release(session.id);
    const prior = this.warm.get(session.id);
    this.warm.delete(session.id);
    let approvalContext =
      prior?.approvalContext ??
      approvalPolicyContext(this.provider, selectedApprovalPolicy(session));
    const rpc =
      prior?.rpc ??
      new RpcProcess(
        this.command,
        ['app-server'],
        session.workspace,
        agentEnvironment(this.secretKeys),
      );
    hooks.observeProcess?.(() => rpc.processAlive);
    let nativePolicy = prior?.nativePolicy;
    let keep = !!prior,
      completed = false;
    let taskClient: Client | undefined;
    const taskNames = new Set<string>();
    let turnId: string | undefined;
    let startingTurn = false,
      turnEnded = false;
    const earlyMessages: RpcMessage[] = [];
    const seenQuestions = new Set<string>();
    const proposedChanges = new Map<string, unknown>();
    const permissionParts = new Map<string | number, string[]>();
    const pendingRequests = new Map<string | number, AbortController>();
    const cancelRequests = () => {
      for (const controller of pendingRequests.values())
        controller.abort(new Error('原生请求已结束'));
      pendingRequests.clear();
    };
    let resolveDone!: () => void, rejectDone!: (error: Error) => void;
    const done = new Promise<void>((resolve, reject) => {
      resolveDone = resolve;
      rejectDone = reject;
    });
    // Register a handler immediately: the server may complete before turn/start responds.
    void done.catch(() => {});
    rpc.onFailure = rejectDone;
    const abort = () => {
      if (turnId && session.nativeId)
        void rpc.request('turn/interrupt', { threadId: session.nativeId, turnId }).catch(() => {});
      rejectDone(new Error('任务已中断'));
      void rpc.close();
    };
    signal.addEventListener('abort', abort, { once: true });
    rpc.onMessage = (message) => {
      // Native events may precede the response. Bind them to its authoritative
      // turn ID before handling lifecycle changes or invoking task tools.
      if (startingTurn) {
        earlyMessages.push(message);
        return;
      }
      if (message.id !== undefined && message.method) {
        if (pendingRequests.has(message.id)) return;
        const controller =
          message.method === 'mcpServer/elicitation/request' ||
          message.method.endsWith('/requestApproval')
            ? new AbortController()
            : undefined;
        if (controller) pendingRequests.set(message.id, controller);
        void this.answer(
          rpc,
          message,
          hooks,
          controller ? AbortSignal.any([signal, controller.signal]) : signal,
          session.workspace,
          taskClient,
          taskNames,
          session.nativeId,
          () => {
            keep = true;
          },
          approvalContext,
          permissionParts,
          (() => {
            const p = message.params as
              { threadId?: string; turnId?: string; itemId?: string } | undefined;
            return message.method === 'item/fileChange/requestApproval' &&
              p &&
              p?.threadId === session.nativeId &&
              p.turnId === turnId &&
              p.itemId
              ? proposedChanges.get(p.itemId)
              : undefined;
          })(),
        )
          .catch((error) => {
            if (!controller?.signal.aborted || signal.aborted) rejectDone(error);
          })
          .finally(() => {
            if (controller && pendingRequests.get(message.id!) === controller)
              pendingRequests.delete(message.id!);
          });
        return;
      }
      try {
        const context = message.params as
          | { threadId?: string; turnId?: string; delta?: unknown; itemId?: unknown; id?: unknown }
          | undefined;
        if (context?.threadId && session.nativeId && context.threadId !== session.nativeId) return;
        if (context?.turnId && turnId && context.turnId !== turnId) return;
        if (
          message.method?.startsWith('item/') &&
          (message.method.endsWith('/delta') || message.method.endsWith('Delta')) &&
          typeof context?.delta === 'string' &&
          context.delta.length > 0
        ) {
          hooks.outputActivity?.();
          const { delta } = context;
          const itemId =
            typeof context.itemId === 'string'
              ? context.itemId
              : typeof context.id === 'string'
                ? context.id
                : undefined;
          if (
            message.method === 'item/agentMessage/delta' ||
            message.method === 'item/agentMessageDelta'
          )
            hooks.streamDelta?.({ kind: 'text', delta, itemId });
          else if (message.method.startsWith('item/reasoning/'))
            hooks.streamDelta?.({ kind: 'reasoning', delta, itemId });
        }
        if (message.method === 'serverRequest/resolved') {
          const p = message.params as { threadId?: string; requestId?: string | number };
          if (p?.threadId === session.nativeId && p.requestId !== undefined) {
            for (const id of permissionParts.get(p.requestId) ?? [String(p.requestId)])
              hooks.approvalResult?.(id, 'native_accepted');
            permissionParts.delete(p.requestId);
          }
          if (p?.threadId === session.nativeId && p.requestId !== undefined)
            pendingRequests.get(p.requestId)?.abort(new Error('原生请求已结束'));
        } else if (message.method === 'thread/tokenUsage/updated') {
          const value = appServerUsage(message.params, session.nativeId, this.provider);
          if (value) hooks.usage?.(value);
        } else if (message.method === 'turn/plan/updated') {
          const value = planUpdate.safeParse(message.params);
          if (
            value.success &&
            value.data.threadId === session.nativeId &&
            value.data.turnId === turnId
          )
            hooks.plan?.({
              source: this.provider,
              nativeTurnId: value.data.turnId,
              ...(value.data.explanation ? { explanation: value.data.explanation } : {}),
              steps: value.data.plan.map((s) => ({
                text: s.step,
                status: s.status === 'inProgress' ? 'in_progress' : s.status,
              })),
            });
        } else if (message.method === 'item/completed') {
          const { item } = itemEvent.parse(message.params);
          if (item.type === 'agentMessage') {
            const question = asyncQuestions.safeParse(item);
            if (question.success && hooks.askAsync) {
              if (!seenQuestions.has(question.data.id)) {
                seenQuestions.add(question.data.id);
                hooks.askAsync({
                  kind: 'question',
                  title: `${agentNames[this.provider]} 需要你补充信息`,
                  detail: '',
                  questions: question.data.questions.map((q, i) => ({
                    id: String(i + 1),
                    question: q.title,
                    options: q.options ?? undefined,
                    allowOther: true,
                    multiSelect: false,
                  })),
                });
              }
            } else if (item.text) hooks.text(item.text);
          }
          const tool = codexTool(item, true);
          if (tool) hooks.tool?.(tool);
        } else if (message.method === 'item/started') {
          const parsed = itemEvent.safeParse(message.params);
          if (parsed.success) {
            const context = message.params as { threadId?: string; turnId?: string };
            if (
              parsed.data.item.type === 'fileChange' &&
              typeof parsed.data.item.id === 'string' &&
              context.threadId === session.nativeId &&
              context.turnId === turnId &&
              proposedChanges.size < 500
            )
              proposedChanges.set(parsed.data.item.id, parsed.data.item.changes);
            const tool = codexTool(parsed.data.item, false);
            if (tool && hooks.tool) hooks.tool(tool);
            else if (!['reasoning', 'userMessage', 'agentMessage'].includes(parsed.data.item.type))
              hooks.activity(parsed.data.item.type);
          }
        } else if (message.method === 'turn/started') {
          const { turn } = turnEvent.parse(message.params);
          if (turn.id !== turnId || turnEnded) return;
          const live = this.live.get(session.id);
          if (live) live.turnId = turnId;
        } else if (message.method === 'turn/completed') {
          const { turn } = turnEvent.parse(message.params);
          if (turn.id !== turnId || turnEnded) return;
          turnEnded = true;
          cancelRequests();
          const live = this.live.get(session.id);
          if (live) live.turnId = undefined;
          if (turn.status === 'completed') resolveDone();
          else
            rejectDone(
              new Error(
                turn.error?.message || `任务${turn.status === 'interrupted' ? '已中断' : '失败'}`,
              ),
            );
        }
      } catch (error) {
        rejectDone(error instanceof Error ? error : new Error(String(error)));
      }
    };
    try {
      if (!prior)
        await rpc.request('initialize', {
          clientInfo: { name: 'tab-ai', title: 'tab-ai', version: '0.4.0' },
          capabilities: { experimentalApi: true },
        });
      if (!prior) rpc.write({ method: 'initialized' });
      let dynamicTools: object[] | undefined;
      let taskToolsSchema: string | undefined;
      if (taskBridge) {
        taskClient = new Client({ name: `tab-ai-${this.provider}-task-tools`, version: '0.4.0' });
        await taskClient.connect(
          new StreamableHTTPClientTransport(new URL(taskBridge.url), {
            requestInit: { headers: { Authorization: `Bearer ${taskBridge.token}` } },
          }),
        );
        const listed = await taskClient.listTools();
        taskToolsSchema = createHash('sha256')
          .update(JSON.stringify(listed.tools.map((t) => t.name).sort()))
          .digest('hex');
        dynamicTools = listed.tools.map((tool) => {
          taskNames.add(tool.name);
          return {
            type: 'function',
            name: tool.name,
            description: tool.description ?? '',
            inputSchema: tool.inputSchema,
          };
        });
      }
      if (session.taskId && !prior) {
        try {
          await preflightAppServerModel(rpc, session, this.provider, signal);
        } catch (error) {
          if (error instanceof AgentPreflightError) throw error;
          throw new AgentPreflightError(errorMessage(error));
        } finally {
          if (session.executionConfig) hooks.executionConfig?.(session.executionConfig);
        }
        if (session.modelFallback)
          hooks.activity(`原生默认模型不可用，当前会话改用 ${session.settings!.model}。`);
      }
      // Only explicit per-session choices override native model defaults.
      if (!prior) await prepareAppServerInstructions(session, rpc, this.provider);
      const taskTools = getAdapterState<'dynamic' | 'mcp'>(session, this.provider, 'taskTools');
      const threadConfig: Record<string, unknown> = { ...traeModelOverrides(session) };
      if (
        session.nativeId &&
        taskBridge &&
        (taskTools !== 'dynamic' || session.taskToolsSchema !== taskToolsSchema)
      ) {
        threadConfig[`mcp_servers.${TASK_MCP_SERVER}`] = {
          url: taskBridge.url,
          http_headers: { Authorization: `Bearer ${taskBridge.token}` },
          enabled: true,
        };
      }
      const result = prior
        ? { thread: { id: prior.threadId, cwd: session.workspace }, ...prior.nativePolicy }
        : threadResult.parse(
            await rpc
              .request(session.nativeId ? 'thread/resume' : 'thread/start', {
                ...(session.nativeId ? { threadId: session.nativeId } : {}),
                cwd: session.workspace,
                ...(executionSandbox(session) ? { sandbox: executionSandbox(session) } : {}),
                ...(!session.nativeId && dynamicTools ? { dynamicTools } : {}),
                ...(Object.keys(threadConfig).length ? { config: threadConfig } : {}),
                ...(nativeApprovalPolicy(session)
                  ? { approvalPolicy: nativeApprovalPolicy(session) }
                  : {}),
                ...(nativeApprovalReviewer(session)
                  ? { approvalsReviewer: nativeApprovalReviewer(session) }
                  : {}),
                ...(session.settings ? { model: session.settings.model } : {}),
                ...(this.provider === 'traecli' && session.settings?.provider
                  ? { modelProvider: session.settings.provider }
                  : {}),
                ...(appServerInstructions(session, this.provider)
                  ? { developerInstructions: appServerInstructions(session, this.provider) }
                  : {}),
              })
              .catch((error) => {
                if (this.provider === 'traecli' && isModelVariantError(errorMessage(error)))
                  throw Object.assign(new AgentPreflightError(errorMessage(error)), {
                    code: 'unsupported_model_variant',
                    model: session.settings?.model,
                  });
                throw error;
              }),
          );
      verifyAppServerExecution(session, result);
      nativePolicy = {
        approvalPolicy: result.approvalPolicy,
        approvalsReviewer: result.approvalsReviewer,
        sandbox: result.sandbox,
      };
      hooks.approvalState?.({
        ...(session.executionPolicy ? { verification: 'native-reported' as const } : {}),
        agent: this.provider,
        nativeId: result.thread.id,
        policy: typeof result.approvalPolicy === 'string' ? result.approvalPolicy : undefined,
        reviewer: result.approvalsReviewer,
        sandbox: result.sandbox?.type,
        sandboxDigest:
          result.sandbox &&
          createHash('sha256').update(JSON.stringify(result.sandbox)).digest('hex'),
        reused: !!prior,
        networkAccess:
          typeof result.sandbox?.networkAccess === 'boolean'
            ? result.sandbox.networkAccess
            : undefined,
        writableRootCount: Array.isArray(result.sandbox?.writableRoots)
          ? result.sandbox.writableRoots.length
          : undefined,
      });
      if (!prior && nativeApprovalReviewer(session) === 'auto_review') {
        if (
          canonicalReviewer(result.approvalsReviewer) !== 'auto_review' ||
          result.approvalPolicy !== 'on-request'
        )
          throw new AgentPreflightError(
            `${agentNames[this.provider]} 未确认本会话自动审查模式；未启动任务，请升级原生版本或选择其他审批模式。`,
          );
        approvalContext = approvalPolicyContext(this.provider, 'on-request-auto-review', true);
      } else if (!prior && canonicalReviewer(result.approvalsReviewer) === 'auto_review') {
        if (nativeApprovalReviewer(session) === 'user')
          throw new AgentPreflightError(
            `${agentNames[this.provider]} 未恢复人工审批模式；未启动任务，请检查原生审批配置。`,
          );
        approvalContext = {
          label: presetLabels['native-auto'],
          description: `原生当前使用自动审查者；额外权限请求由 ${agentNames[this.provider]} 按风险和用户授权判断。`,
        };
      } else if (result.approvalPolicy !== undefined)
        approvalContext = approvalPolicyContext(this.provider, result.approvalPolicy, true);
      if (
        (session.nativeId && result.thread.id !== session.nativeId) ||
        (result.thread.cwd !== undefined && !sameWorkspace(result.thread.cwd, session.workspace))
      )
        throw new AgentPreflightError(
          `${agentNames[this.provider]} 原生会话或工作目录与请求不匹配；未创建替代上下文。`,
        );
      if (taskBridge) {
        const changed = session.nativeId && session.taskToolsSchema !== taskToolsSchema;
        if (changed || !taskTools)
          setAdapterState(
            session,
            this.provider,
            'taskTools',
            session.nativeId ? 'mcp' : 'dynamic',
          );
        if (taskToolsSchema) session.taskToolsSchema = taskToolsSchema;
      }
      exposeLegacyAdapterFields(session);
      session.nativeId = result.thread.id;
      this.live.set(session.id, { rpc, threadId: result.thread.id });
      this.maintenance.attach(session.id, rpc);
      hooks.nativeId(result.thread.id);
      signal.throwIfAborted();
      hooks.input?.({
        text,
        nativeId: result.thread.id,
        instructions: appServerInstructions(session, this.provider),
        instructionMode: this.provider === 'traecli' ? 'traecli-developer' : 'codex-developer',
      });
      startingTurn = true;
      const started = z.object({ turn: z.object({ id: z.string() }) }).parse(
        await rpc.request('turn/start', {
          threadId: result.thread.id,
          cwd: session.workspace,
          input: [{ type: 'text', text, text_elements: [] }],
          ...(session.settings
            ? {
                model: session.settings.model,
                ...(this.provider === 'traecli' && session.settings.provider
                  ? { modelProvider: session.settings.provider }
                  : {}),
                ...(session.settings.effort ? { effort: session.settings.effort } : {}),
              }
            : {}),
        }),
      );
      startingTurn = false;
      turnId = started.turn.id;
      hooks.inputAccepted?.({
        nativeId: result.thread.id,
        nativeTurnId: turnId,
        evidence: 'turn/start response',
      });
      this.live.get(session.id)!.turnId = turnId;
      signal.throwIfAborted();
      for (const message of earlyMessages.splice(0)) rpc.onMessage(message);
      await done;
      completed = true;
    } finally {
      cancelRequests();
      if (this.live.get(session.id)?.rpc === rpc) this.live.delete(session.id);
      this.maintenance.detach(session.id, rpc);
      signal.removeEventListener('abort', abort);
      await taskClient?.close().catch(() => {});
      this.running.delete(session.id);
      if (completed && keep && !signal.aborted) {
        while (this.warm.size >= this.maxIdleWorkers && this.warm.size)
          await this.release(
            this.warm.keys().next().value!,
            '本会话原生授权缓存因空闲实例回收而失效；历史保留，下次需要时重新审批',
          );
        this.warm.set(session.id, {
          rpc,
          threadId: session.nativeId!,
          fingerprint: this.fingerprint(session),
          approvalContext,
          nativePolicy,
          discard: (reason) => hooks.activity(reason),
        });
        this.maintenance.attach(session.id, rpc);
        rpc.onFailure = () => {
          void this.release(session.id);
        };
        // Idle workers have no authority to start untracked turns or tools.
        rpc.onMessage = (message) => {
          if ((message.id !== undefined && message.method) || message.method === 'turn/started')
            void this.release(session.id);
        };
      } else await rpc.close();
    }
  }
  private async answer(
    rpc: RpcProcess,
    message: RpcMessage,
    hooks: AgentRun['hooks'],
    signal: AbortSignal,
    workspace: string,
    taskClient?: Client,
    taskNames?: Set<string>,
    threadId?: string,
    onSessionApproval?: () => void,
    approvalContext?: Interaction['approvalContext'],
    permissionParts?: Map<string | number, string[]>,
    proposedChanges?: unknown,
  ): Promise<void> {
    const method = message.method!;
    let result: unknown;
    if (method === 'item/tool/call' && taskClient) {
      const params = z
        .object({
          threadId: z.string(),
          callId: z.string(),
          turnId: z.string(),
          tool: z.string(),
          namespace: z.string().nullable().optional(),
          arguments: z.record(z.string(), z.unknown()),
        })
        .parse(message.params);
      const active = [...this.live.values()].find((value) => value.rpc === rpc);
      if (
        params.threadId !== threadId ||
        params.turnId !== active?.turnId ||
        params.namespace ||
        !taskNames?.has(params.tool)
      )
        throw new Error('任务工具不属于当前会话或轮次');
      hooks.tool?.({
        id: params.callId,
        name: params.tool,
        status: 'running',
        input: JSON.stringify(params.arguments),
      });
      const output = await taskClient.callTool({ name: params.tool, arguments: params.arguments });
      const content = Array.isArray(output.content)
        ? output.content
            .filter((c: any) => c.type === 'text')
            .map((c: any) => ({ type: 'inputText', text: String(c.text) }))
        : [];
      result = { contentItems: content, success: !output.isError };
      hooks.tool?.({
        id: params.callId,
        name: params.tool,
        status: output.isError ? 'failed' : 'completed',
        output: content.map((c) => c.text).join('\n'),
      });
    } else if (method === 'item/permissions/requestApproval') {
      const active = [...this.live.values()].find((v) => v.rpc === rpc);
      const expected = active?.turnId;
      const { response, ids } = await requestTurnPermissions(
        this.provider,
        message.params,
        String(message.id),
        threadId,
        expected,
        hooks,
        signal,
      );
      if (!expected || active?.turnId !== expected || signal.aborted) throw Error('本轮已结束');
      permissionParts?.set(message.id!, ids);
      rpc.write({ id: message.id, result: response });
      for (const id of ids) hooks.approvalResult?.(id, 'native_submitted');
      return;
    } else if (
      method === 'item/commandExecution/requestApproval' ||
      method === 'item/fileChange/requestApproval'
    ) {
      const params = z
        .object({
          threadId: z.string().optional(),
          turnId: z.string().optional(),
          availableDecisions: z.array(z.unknown()).nullish(),
          proposedExecpolicyAmendment: z.array(z.string()).nullish(),
          commandActions: z.array(z.unknown()).nullish(),
        })
        .passthrough()
        .parse(message.params);
      if (params.threadId && params.threadId !== threadId)
        throw Error('审批请求不属于当前原生会话');
      const nativeActions = {
        allow: 'accept',
        session: 'acceptForSession',
        deny: 'decline',
        cancel: 'cancel',
      };
      const prefix = params.proposedExecpolicyAmendment;
      const amend =
        method === 'item/commandExecution/requestApproval' &&
        !!prefix?.length &&
        params.availableDecisions?.some(
          (d) =>
            d === 'acceptWithExecpolicyAmendment' ||
            (!!d && typeof d === 'object' && Object.hasOwn(d, 'acceptWithExecpolicyAmendment')),
        );
      const choices = approvalChoices(true, true).filter(
        (c) =>
          c.id !== 'auto' &&
          !isTurnScope(c.id) &&
          (!params.availableDecisions ||
            params.availableDecisions.includes(nativeActions[c.id]) ||
            (c.id === 'session' && amend)),
      );
      if (amend) {
        const option = choices.find((c) => c.id === 'session')!;
        option.label = '允许原生命令前缀';
        option.description =
          '向原生执行策略添加命令前缀规则，匹配此前缀的其他参数也可能获准。前缀为 ' +
          prefix.join(' ');
      }
      const active = [...this.live.values()].find((v) => v.rpc === rpc);
      if (params.turnId && (!active?.turnId || params.turnId !== active.turnId))
        throw Error('审批请求不属于当前原生轮次');
      const payload = {
        ...params,
        ...(params.changes === undefined && proposedChanges !== undefined
          ? { changes: proposedChanges }
          : {}),
      };
      if (
        params.changes !== undefined &&
        proposedChanges !== undefined &&
        JSON.stringify(params.changes) !== JSON.stringify(proposedChanges)
      )
        throw Error('文件审批与原生提案不一致，未批准。');
      const requiresHuman =
        !normalCommandKind(params.kind) ||
        !params.turnId ||
        !params.threadId ||
        !params.itemId ||
        nonLocalEnvironment(params.environmentId);
      if (params.kind === 'humanCommand')
        throw Error('当前接入未协商强制人工检查点，请在原生终端确认。');
      if (!choices.length) throw Error('原生请求没有支持的决定。');
      const request = {
        kind: 'approval' as const,
        approvalEvidence: {
          ...approvalEvidence(
            this.provider,
            String(message.id),
            method.includes('commandExecution') ? 'command' : 'edit',
            payload,
            typeof params.itemId === 'string' ? params.itemId : undefined,
          ),
          ...(amend ? { nativeScopedRule: true } : {}),
          ...(requiresHuman
            ? { requireHuman: '命令类型、调用归属或实际执行环境需要人工确认。' }
            : {}),
        },
        approvalAutomation: AGENT_DESCRIPTORS[this.provider].approvalAutomationTag,
        title: method.includes('commandExecution')
          ? `${agentNames[this.provider]} 请求执行命令`
          : `${agentNames[this.provider]} 请求修改文件`,
        ...approvalPresentation(payload, workspace, true, method.includes('commandExecution')),
        approvalOptions: choices,
        approvalContext,
      };
      const answer = await hooks.ask(request, signal),
        action = approvalAction(answer);
      if (action === 'auto' || isTurnScope(action) || !choices.some((c) => c.id === action))
        throw Error('原生请求不支持此审批范围');
      if (action === 'session') onSessionApproval?.();
      hooks.approvalResult?.(String(message.id), 'native_unconfirmed');
      result = {
        decision:
          action === 'session' && amend
            ? { acceptWithExecpolicyAmendment: { execpolicy_amendment: prefix } }
            : nativeActions[action],
      };
    } else if (method === 'mcpServer/elicitation/request') {
      const parsed = elicitationEnvelope.safeParse(message.params),
        active = [...this.live.values()].find((v) => v.rpc === rpc);
      if (
        !parsed.success ||
        parsed.data.threadId !== threadId ||
        (parsed.data.turnId && parsed.data.turnId !== active?.turnId)
      ) {
        rpc.write({
          id: message.id,
          error: {
            code: -32602,
            message: 'MCP request does not belong to the active thread or turn',
          },
        });
        return;
      }
      result = await codexElicitation(parsed.data, hooks, signal);
    } else if (method === 'item/tool/requestUserInput') {
      const context = z
        .object({ threadId: z.string().optional(), turnId: z.string().optional() })
        .parse(message.params);
      const active = [...this.live.values()].find((v) => v.rpc === rpc);
      if (
        (context.threadId && context.threadId !== threadId) ||
        (context.turnId && context.turnId !== active?.turnId)
      )
        throw new Error('提问请求不属于当前原生会话或轮次');
      const parsed = questions.parse(message.params);
      if (parsed.questions.some((q) => q.isSecret)) {
        rpc.write({
          id: message.id,
          error: {
            code: -32602,
            message: 'Secret input is not supported over chat. Use the native terminal.',
          },
        });
        throw new Error('Agent 请求敏感输入，请在原生终端中继续。');
      }
      const answer = await hooks.ask(
        {
          kind: 'question',
          title: `${agentNames[this.provider]} 需要你的回答`,
          detail: '',
          questions: parsed.questions.map((q) => ({
            id: q.id,
            question: q.question,
            options: q.options?.map((o) => o.label),
            descriptions: q.options?.map((o) => o.description ?? ''),
            multiSelect: false,
            allowOther: q.isOther ?? true,
          })),
        },
        signal,
      );
      result = {
        answers:
          'answers' in answer
            ? Object.fromEntries(
                Object.entries(answer.answers).map(([key, values]) => [key, { answers: values }]),
              )
            : {},
      };
    } else {
      // Fail closed for newer protocol requests instead of silently authorizing them.
      rpc.write({
        id: message.id,
        error: { code: -32601, message: `Unsupported native request: ${method}` },
      });
      throw new Error(`需要原生终端处理的请求: ${method}`);
    }
    signal.throwIfAborted();
    rpc.write({ id: message.id, result });
  }
}
