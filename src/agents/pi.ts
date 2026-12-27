import { AGENT_DESCRIPTORS } from './registry.js';
import { existsSync } from 'node:fs';
import { chown, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { z } from 'zod';
import { agentInstructions } from '../core/channel-instructions.js';
import {
  AgentPreflightError,
  type AgentAdapter,
  type AgentHooks,
  type AgentRun,
  type AgentUsage,
  type Session,
} from '../core/types.js';
import { protectedApprovalPath } from '../core/approval-paths.js';
import { agentEnvironment } from './environment.js';
import { withPiRpc, type PiRpc, type PiEvent } from './pi-rpc.js';
import { piLaunchCommand, type PiRunAs } from './pi-launch.js';
import { PiRunExtension } from './pi-extension.js';
import { redactToolText } from '../core/tool-privacy.js';

const levels = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
const modelSchema = z.object({
  provider: z.string().min(1),
  id: z.string().min(1),
  name: z.string(),
  reasoning: z.boolean(),
  thinkingLevelMap: z.record(z.string(), z.string().nullable()).optional(),
});
const stateSchema = z.object({
  sessionFile: z.string().refine(isAbsolute),
  model: modelSchema.optional(),
  thinkingLevel: z.string().optional(),
});
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const tokensSchema = z.object({
  input: count,
  output: count,
  cacheRead: count,
  cacheWrite: count,
  totalTokens: count.optional(),
});
const statsSchema = z.object({
  tokens: tokensSchema.extend({ total: count }),
  contextUsage: z.object({ tokens: count.nullable(), contextWindow: count.positive() }).nullish(),
});
const messageSchema = z.object({
  role: z.literal('assistant'),
  provider: z.string(),
  model: z.string(),
  stopReason: z.string(),
  errorMessage: z.string().optional(),
  usage: tokensSchema.optional(),
  content: z.array(z.object({ type: z.string(), text: z.string().optional() })),
});
const toolSchema = z.object({
  toolCallId: z.string(),
  toolName: z.string(),
  args: z.unknown().optional(),
  result: z.unknown().optional(),
  isError: z.boolean().optional(),
  partialResult: z.unknown().optional(),
  durationMs: z.number().nonnegative().optional(),
  parentToolCallId: z.string().optional(),
});
const dialogSchema = z.object({
  id: z.string(),
  method: z.enum(['select', 'confirm', 'input', 'editor']),
  title: z.string(),
  message: z.string().optional(),
  prefill: z.string().optional(),
  placeholder: z.string().optional(),
  options: z.array(z.string()).optional(),
  timeout: z.number().int().positive().max(2_147_483_647).optional(),
});

function modelId(model: z.infer<typeof modelSchema>): string {
  return `${model.provider}/${model.id}`;
}

function breakdown(tokens: z.infer<typeof tokensSchema>) {
  return {
    inputTokens: tokens.input + tokens.cacheRead,
    cachedInputTokens: tokens.cacheRead,
    cacheWriteInputTokens: tokens.cacheWrite,
    outputTokens: tokens.output,
    totalTokens: tokens.totalTokens,
  };
}

async function sessionUsage(rpc: PiRpc): Promise<AgentUsage | undefined> {
  const stats = statsSchema.safeParse(await rpc.request('get_session_stats', {}, 5_000));
  if (!stats.success) return;
  const { tokens, contextUsage } = stats.data;
  return {
    source: 'pi',
    total: breakdown({ ...tokens, totalTokens: tokens.total }),
    totalScope: 'session',
    ...(contextUsage && typeof contextUsage.tokens === 'number'
      ? { contextTokens: contextUsage.tokens, contextKind: 'native' as const }
      : {}),
    modelContextWindow: contextUsage?.contextWindow,
  };
}

async function dialog(rpc: PiRpc, event: PiEvent, signal: AbortSignal, hooks?: AgentHooks) {
  const parsed = dialogSchema.safeParse(event);
  if (!parsed.success) return;
  const { id, method, title, message, timeout, placeholder, prefill } = parsed.data;
  const options = method === 'confirm' ? ['确认', '拒绝'] : parsed.data.options;
  const respond = (fields: { value: string } | { confirmed: boolean } | { cancelled: true }) => {
    if (!signal.aborted) rpc.send({ type: 'extension_ui_response', id, ...fields });
  };
  if (!hooks) return respond({ cancelled: true });
  const answer = await hooks
    .ask(
      {
        kind: 'question',
        title: 'Pi 扩展需要你的回答',
        humanOnly: true,
        detail: redactToolText(message ?? prefill ?? placeholder ?? '', 4000),
        ...(timeout ? { expiresAt: Date.now() + timeout } : {}),
        questions: [{ id, question: title, options, allowOther: !options }],
      },
      signal,
    )
    .catch(() => undefined);
  if (signal.aborted) return;
  const value =
    answer && 'answers' in answer && answer.action !== 'cancel' && answer.action !== 'decline'
      ? answer.answers[id]?.[0]
      : undefined;
  if (value === undefined || (options && !options.includes(value)))
    return respond({ cancelled: true });
  respond(method === 'confirm' ? { confirmed: value === '确认' } : { value });
}

export class PiAdapter implements AgentAdapter {
  private active = new Map<string, PiRpc>();

  constructor(
    private command: string,
    private secretKeys: string[] = [],
    private runAs?: PiRunAs,
  ) {}

  private modelOption(session: Session): string | undefined {
    const settings = session.settings;
    if (!settings) return;
    return settings.provider && !settings.model.startsWith(`${settings.provider}/`)
      ? `${settings.provider}/${settings.model}`
      : settings.model;
  }

  private sessionArgs(session: Session, instructions = agentInstructions(session)): string[] {
    const args: string[] = [];
    if (session.nativeId) {
      if (!isAbsolute(session.nativeId) || !existsSync(session.nativeId))
        throw new Error('Pi 原生会话文件不存在，请检查原生会话存储。');
      args.push('--session', session.nativeId);
    }
    const model = this.modelOption(session);
    if (model) args.push('--model', model);
    if (session.settings?.effort) args.push('--thinking', session.settings.effort);
    if (instructions) args.push('--append-system-prompt', `【tab-ai 会话指令】\n${instructions}`);
    return args;
  }

  resumeCommand(session: Session): string[] {
    return [...piLaunchCommand(this.command, this.runAs), ...this.sessionArgs(session)];
  }

  async executionCapabilities() {
    return {
      presets: ['inherit', 'ask', 'risk'] as ['inherit', 'ask', 'risk'],
      boundaries: ['inherit'] as ['inherit'],
      readOnlyTools: true,
      source: 'Pi 执行前审批扩展',
      detail:
        '支持人工确认和风险分级。只读模式由工具扩展限制，沙箱沿用运行环境。' +
        (this.runAs ? `使用独立系统账号 UID ${this.runAs.uid} 隔离执行。` : ''),
    };
  }

  async approvalModes() {
    return AGENT_DESCRIPTORS.pi.approvalModes().map((m) => m.id);
  }

  private async withRpc<T>(
    session: Session,
    args: string[],
    signal: AbortSignal,
    action: (rpc: PiRpc) => Promise<T>,
  ): Promise<T> {
    return withPiRpc(
      piLaunchCommand(this.command, this.runAs),
      args,
      session.workspace,
      agentEnvironment(this.secretKeys),
      signal,
      (rpc) => {
        rpc.onEvent = (event) => {
          if (event.type === 'extension_ui_request')
            void dialog(rpc, event, signal).catch(() => {});
        };
        return action(rpc);
      },
    );
  }

  private async state(rpc: PiRpc, session: Session) {
    const state = stateSchema.parse(await rpc.request('get_state'));
    if (session.nativeId && state.sessionFile !== session.nativeId)
      throw new Error('Pi 原生会话与请求不匹配。');
    const expected = this.modelOption(session);
    const model = state.model;
    if (expected && (!model || ![model.id, modelId(model)].includes(expected)))
      throw new Error(`Pi 未选中指定模型 ${expected}，请检查模型配置。`);
    if (session.settings?.effort && state.thinkingLevel !== session.settings.effort)
      throw new Error(`Pi 未选中指定思考档位 ${session.settings.effort}。`);
    return state;
  }

  async models(session: Session, signal: AbortSignal) {
    return this.withRpc(session, ['--no-session'], signal, async (rpc) => {
      const { models } = z
        .object({ models: z.array(modelSchema) })
        .parse(await rpc.request('get_available_models'));
      return models.map((model) => ({
        id: modelId(model),
        provider: model.provider,
        label: `${model.name} · ${model.provider}`,
        efforts: model.reasoning
          ? levels
              .filter((id) => {
                const mapped = model.thinkingLevelMap?.[id];
                return (
                  mapped !== null && (mapped !== undefined || (id !== 'xhigh' && id !== 'max'))
                );
              })
              .map((id) => ({ id, label: id }))
          : [],
      }));
    });
  }

  async compact(session: Session, signal: AbortSignal) {
    if (!session.nativeId) return { compacted: false };
    return this.withRpc(session, this.sessionArgs(session), signal, async (rpc) => {
      await this.state(rpc, session);
      signal.throwIfAborted();
      const result = z.object({ tokensBefore: count, usage: tokensSchema.optional() });
      let data: z.infer<typeof result>;
      try {
        data = result.parse(await rpc.request('compact', {}, 0));
      } catch (error) {
        if (
          error instanceof Error &&
          /^(Already compacted|Nothing to compact)\b/i.test(error.message)
        )
          return { compacted: false, detail: error.message };
        throw error;
      }
      const usage = await sessionUsage(rpc).catch(() => undefined);
      return {
        compacted: true,
        contextBefore: data.tokensBefore,
        usage: data.usage
          ? { ...usage, source: 'pi' as const, last: breakdown(data.usage) }
          : usage,
      };
    });
  }

  async steer(session: Session, text: string, signal: AbortSignal): Promise<boolean> {
    signal.throwIfAborted();
    const rpc = this.active.get(session.id);
    if (!rpc) return false;
    const result = await rpc.request('steer', { message: text });
    // An unexpected response is not proof that the message was rejected.
    z.object({ disposition: z.literal('queued') }).parse(result);
    return true;
  }

  async run({ session, text, signal, hooks, taskBridge }: AgentRun): Promise<void> {
    let directory: string | undefined;
    const extension = new PiRunExtension(taskBridge, this.runAs?.uid);
    try {
      let instructions = agentInstructions(session);
      directory = await mkdtemp(join(tmpdir(), 'tab-ai-pi-'));
      const extensionFile = join(directory, 'tab-ai.ts');
      await writeFile(
        extensionFile,
        extension.source(session.executionPolicy?.boundary === 'read-only'),
        { mode: 0o600 },
      );
      if (this.runAs) {
        await chown(extensionFile, this.runAs.uid, this.runAs.gid);
        await chown(directory, this.runAs.uid, this.runAs.gid);
      }
      if (taskBridge) {
        instructions = [
          instructions,
          `Pi 中 tab-ai 任务和话题工具以 ${AGENT_DESCRIPTORS.pi.taskToolName('')} 为前缀，例如 task_report_read 对应 ${AGENT_DESCRIPTORS.pi.taskToolName('task_report_read')}。`,
        ]
          .filter(Boolean)
          .join('\n\n');
      }
      await this.withRpc(
        session,
        [...this.sessionArgs(session, instructions), '--extension', extensionFile],
        signal,
        async (rpc) => {
          const state = await this.state(rpc, session);
          signal.throwIfAborted();
          let settled!: () => void;
          let idle = false;
          let nativeAborted = false;
          const finished = new Promise<void>((resolve) => (settled = resolve));
          let recorded = false;
          const toolProgress = new Map<
            string,
            { started: number; lastUpdate: number; protectedOutput: boolean }
          >();
          let verified = false;
          const reportGate = () =>
            hooks.approvalState?.({
              agent: 'pi',
              nativeId: recorded ? state.sessionFile : undefined,
              policy: 'on-request',
              reviewer: 'user',
              verification: 'native-reported',
            });
          let lastMessage: z.infer<typeof messageSchema> | undefined;
          const recordNative = () => {
            if (!recorded && existsSync(state.sessionFile)) {
              recorded = true;
              hooks.nativeId(state.sessionFile);
              if (verified) reportGate();
            }
            return recorded;
          };
          recordNative();
          rpc.onEvent = (event) => {
            if (signal.aborted) return;
            if (event.type === 'entry_appended') recordNative();
            if (event.type === 'message_update' || event.type === 'auto_retry_start') {
              hooks.outputActivity?.();
              if (event.type === 'message_update') {
                const update = event.assistantMessageEvent as
                  { type?: unknown; delta?: unknown } | undefined;
                if (typeof update?.delta === 'string' && update.delta) {
                  if (update.type === 'text_delta')
                    hooks.streamDelta?.({ kind: 'text', delta: update.delta });
                  else if (update.type === 'thinking_delta')
                    hooks.streamDelta?.({ kind: 'reasoning', delta: update.delta });
                }
              }
            } else if (event.type === 'message_end') {
              const parsed = messageSchema.safeParse(event.message);
              if (!parsed.success) return;
              recordNative();
              lastMessage = parsed.data;
              const { content, usage, provider, model, stopReason } = parsed.data;
              if (usage && recorded)
                hooks.usage?.({
                  source: 'pi',
                  last: breakdown(usage),
                  actualModel: `${provider}/${model}`,
                });
              if (stopReason !== 'error' && stopReason !== 'aborted') {
                const output = content
                  .filter((part) => part.type === 'text')
                  .map((part) => part.text)
                  .join('\n');
                if (output.trim()) hooks.text(output);
              }
            } else if (
              ['tool_execution_start', 'tool_execution_update', 'tool_execution_end'].includes(
                event.type,
              )
            ) {
              hooks.outputActivity?.();
              const tool = toolSchema.safeParse(event);
              if (!tool.success) return;
              const {
                toolCallId,
                toolName,
                args,
                result,
                partialResult,
                durationMs,
                parentToolCallId,
                isError,
              } = tool.data;
              const end = event.type === 'tool_execution_end';
              const update = event.type === 'tool_execution_update';
              const now = performance.now();
              const path = z.object({ path: z.string() }).safeParse(args);
              const progress = toolProgress.get(toolCallId) ?? {
                started: now,
                lastUpdate: -Infinity,
                protectedOutput: path.success && protectedApprovalPath(path.data.path),
              };
              if (update && now - progress.lastUpdate < 1000) return;
              if (update) progress.lastUpdate = now;
              if (end) toolProgress.delete(toolCallId);
              else toolProgress.set(toolCallId, progress);
              const output = result ?? partialResult;
              const exit = z
                .object({
                  exitCode: z.number().int().optional(),
                  details: z.object({ exitCode: z.number().int().optional() }).nullish(),
                })
                .safeParse(output);
              hooks.tool?.({
                id: toolCallId,
                name: toolName,
                status: extension.isBlocked(toolCallId)
                  ? 'blocked'
                  : !end
                    ? 'running'
                    : isError
                      ? 'failed'
                      : 'completed',
                ...(args === undefined ? {} : { input: redactToolText(args) }),
                ...(output === undefined
                  ? {}
                  : {
                      output: progress.protectedOutput
                        ? '[受保护路径的输出已省略]'
                        : redactToolText(output),
                    }),
                ...(durationMs !== undefined || update
                  ? { durationMs: durationMs ?? now - progress.started }
                  : {}),
                ...(parentToolCallId ? { parentToolId: parentToolCallId } : {}),
                ...(end && exit.success
                  ? { exitCode: exit.data.exitCode ?? exit.data.details?.exitCode }
                  : {}),
              });
            } else if (event.type === 'extension_ui_request') {
              const handling = extension.handles(event)
                ? extension.handle(
                    rpc,
                    event,
                    { nativeId: state.sessionFile, workspace: session.workspace },
                    signal,
                    hooks,
                    recordNative,
                  )
                : dialog(rpc, event, signal, hooks);
              void handling.catch((error) => rpc.fail(error));
            } else if (event.type === 'agent_settled') {
              idle = true;
              nativeAborted = event.aborted === true;
              this.active.delete(session.id);
              settled();
            }
          };
          try {
            await extension.verify(rpc);
          } catch (error) {
            throw new AgentPreflightError(
              redactToolText(error instanceof Error ? error.message : 'Pi 执行前核验失败。', 2000),
              { cause: error },
            );
          }
          signal.throwIfAborted();
          verified = true;
          reportGate();
          hooks.input?.({
            text,
            instructions,
            nativeId: recorded ? state.sessionFile : undefined,
            instructionMode: 'pi-append',
          });
          const response = z
            .object({ disposition: z.enum(['started', 'handled']) })
            .parse(await rpc.request('prompt', { message: text }, 0));
          recordNative();
          hooks.inputAccepted?.({
            nativeId:
              response.disposition === 'started' || recorded ? state.sessionFile : undefined,
            evidence: `Pi prompt ${response.disposition}`,
          });
          if (response.disposition === 'started') {
            if (!idle) this.active.set(session.id, rpc);
            await finished;
            this.active.delete(session.id);
          }
          signal.throwIfAborted();
          recordNative();
          await this.state(rpc, { ...session, nativeId: state.sessionFile });
          const usage =
            recorded && hooks.usage ? await sessionUsage(rpc).catch(() => undefined) : undefined;
          if (usage) hooks.usage?.(usage);
          if (nativeAborted || lastMessage?.stopReason === 'aborted')
            throw new Error('Pi 已中止本轮执行。');
          if (lastMessage?.stopReason === 'error')
            throw new Error(redactToolText(lastMessage.errorMessage || 'Pi 模型请求失败。', 2000));
        },
      );
    } finally {
      this.active.delete(session.id);
      extension.close();
      if (directory) await rm(directory, { recursive: true, force: true });
    }
  }
}
