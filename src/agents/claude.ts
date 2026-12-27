import { AGENT_DESCRIPTORS } from './registry.js';
import { isTaskBridgeToolName } from '../core/task-bridge.js';
import { resolve } from 'node:path';
import {
  canonicalApprovalPath,
  insideApprovalRoot,
  protectedApprovalPath,
  sensitiveSecretPath,
} from '../core/approval-paths.js';
import { executionNativePolicy, type ExecutionCapabilities } from '../core/execution-policy.js';
import { approvalEvidence } from './approval-evidence.js';
import { approvalControlMode, controlledNativePolicy } from '../core/approval-control.js';
import { claudeUsage } from './token-usage.js';
import { TASK_MCP_SERVER } from '../brand.js';
import { ScopedGrants } from './scoped-grants.js';
import { approvalChoices, approvalAction } from '../core/approval-decisions.js';
import {
  query,
  type Options,
  type HookCallback,
  type SDKMessage,
  type ModelInfo,
} from '@anthropic-ai/claude-agent-sdk';
import { z } from 'zod';
import { ClaudePlans } from './claude-plans.js';
import { approvalPresentation } from './approval.js';
import { toolText } from './tool-events.js';
import {
  AgentPreflightError,
  type AgentAdapter,
  type AgentModel,
  type AgentRun,
  type Session,
  type AgentUsage,
  type CompactionResult,
} from '../core/types.js';
import { agentEnvironment } from './environment.js';
import { agentInstructions } from '../core/channel-instructions.js';
import { InteractionTimeoutError } from '../core/interactions.js';

const fileTools = new Set(['Read', 'Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

function fileBoundaryGuard(workspace: string, quiet: boolean): HookCallback {
  return async (event) => {
    if (event.hook_event_name !== 'PreToolUse' || !fileTools.has(event.tool_name)) return {};
    const input = event.tool_input;
    const paths =
      input && typeof input === 'object'
        ? Object.entries(input).filter(([key]) =>
            ['file_path', 'path', 'notebook_path'].includes(key),
          )
        : [];
    const mode = event.tool_name === 'Read' ? 'read' : 'write';
    const protectedPath = (path: string) =>
      quiet ? sensitiveSecretPath(path) : protectedApprovalPath(path, mode);
    try {
      const root = canonicalApprovalPath(workspace);
      if (
        paths.length &&
        paths.every(([, path]) => {
          if (
            typeof path !== 'string' ||
            !path.trim() ||
            path.startsWith('~') ||
            path.split('/').includes('..')
          )
            return false;
          const absolute = resolve(workspace, path);
          const resolved = canonicalApprovalPath(absolute);
          return (
            insideApprovalRoot(resolved, root) &&
            !protectedPath(absolute) &&
            !protectedPath(resolved)
          );
        })
      )
        return {};
    } catch {
      // Dangling links and unresolvable targets require the same boundary decision.
    }
    return {
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: quiet ? 'deny' : 'ask',
        permissionDecisionReason: quiet
          ? '沙箱边界禁止内置文件工具访问工作区外或受保护路径。'
          : '目标路径超出工作区或属于受保护文件，需人工确认。',
      },
    };
  };
}

const questionInput = z.object({
  questions: z.array(
    z.object({
      question: z.string(),
      multiSelect: z.boolean().optional(),
      options: z
        .array(z.object({ label: z.string(), description: z.string().optional() }))
        .optional(),
    }),
  ),
});

export function nativeClaudeOptions(
  cwd: string,
  command?: string,
  secretKeys: string[] = [],
): Options {
  return {
    cwd,
    ...(command ? { pathToClaudeCodeExecutable: command } : {}),
    // SDK defaults differ from the CLI; explicitly select the unmodified native preset.
    systemPrompt: { type: 'preset', preset: 'claude_code' },
    settingSources: ['user', 'project', 'local'],
    env: agentEnvironment(secretKeys),
  };
}
export type ClaudeQuery = (
  input: Parameters<typeof query>[0],
) => AsyncIterable<SDKMessage> & { close(): void; supportedModels?(): Promise<ModelInfo[]> };
export class ClaudeAdapter implements AgentAdapter {
  readonly supportsPlans = AGENT_DESCRIPTORS.claude.supports.plans;
  readonly requiresPlanDiscovery = true;
  private grants = new ScopedGrants();
  async release(id: string) {
    this.grants.clear(id);
  }
  async close() {
    this.grants.close();
  }
  constructor(
    private command?: string,
    private secretKeys: string[] = [],
    private queryRuntime: ClaudeQuery = query,
  ) {}
  async executionCapabilities(): Promise<ExecutionCapabilities> {
    return {
      presets: ['inherit', 'ask', 'risk', 'quiet'],
      boundaries: ['inherit', 'sandbox', 'unrestricted'],
      source: 'Claude Agent SDK',
      detail:
        'SDK 权限模式与 Bash 沙箱分别设置；组织禁止/强制询问仍生效。沙箱限制仅适用于原生支持的工具。原生 auto 受模型/账户限制，尚未核验则不展示。',
    };
  }
  async approvalModes() {
    return AGENT_DESCRIPTORS.claude
      .approvalModes()
      .map((m) => m.id)
      .filter((id) => id !== 'native');
  }
  async compact(session: Session, signal: AbortSignal): Promise<CompactionResult> {
    signal.throwIfAborted();
    if (!session.nativeId) throw new Error('此会话尚无原生历史。');
    const controller = new AbortController(),
      abort = () => controller.abort();
    signal.addEventListener('abort', abort, { once: true });
    let usage: AgentUsage | undefined, contextBefore: number | undefined;
    let compacted = false,
      resultText = '',
      completed = false;
    const conversation = this.queryRuntime({
      prompt: '/compact',
      options: {
        ...nativeClaudeOptions(session.workspace, this.command, this.secretKeys),
        resume: session.nativeId,
        ...(agentInstructions(session)
          ? {
              systemPrompt: {
                type: 'preset' as const,
                preset: 'claude_code' as const,
                append: agentInstructions(session),
              },
            }
          : {}),
        ...(session.settings ? { model: session.settings.model } : {}),
        abortController: controller,
        maxTurns: 1,
        tools: [],
        mcpServers: {},
        strictMcpConfig: true,
        canUseTool: async () => ({
          behavior: 'deny' as const,
          message: '会话压缩期间不执行工作工具。',
        }),
      },
    });
    try {
      for await (const message of conversation) {
        signal.throwIfAborted();
        if (
          (message.type === 'system' &&
            (message.subtype === 'init' || message.subtype === 'compact_boundary')) ||
          message.type === 'result'
        ) {
          if (message.session_id !== session.nativeId)
            throw new Error('Claude 恢复了不同的原生会话；未替换当前上下文。');
        }
        if (message.type === 'system' && message.subtype === 'compact_boundary') {
          compacted = true;
          const metadata = z
            .object({
              pre_tokens: z.number().int().nonnegative(),
              post_tokens: z.number().int().nonnegative().optional(),
            })
            .safeParse(message.compact_metadata);
          if (metadata.success) {
            contextBefore = metadata.data.pre_tokens;
            if (metadata.data.post_tokens !== undefined)
              usage = {
                source: 'claude',
                contextTokens: metadata.data.post_tokens,
                contextKind: 'native',
              };
          }
        }
        if (message.type === 'result') {
          if (message.is_error || message.subtype !== 'success')
            throw new Error('Claude 原生压缩失败，请检查原生登录、额度及会话状态。');
          completed = true;
          resultText = message.result;
          const reported = claudeUsage(message);
          if (reported) usage = { ...usage, ...reported };
        }
      }
      signal.throwIfAborted();
      if (!completed) throw new Error('未收到 Claude 压缩结果。');
      return {
        compacted,
        ...(usage ? { usage } : {}),
        ...(contextBefore === undefined ? {} : { contextBefore }),
        ...(!compacted ? { detail: resultText || '原生会话没有足够内容可压缩。' } : {}),
      };
    } finally {
      signal.removeEventListener('abort', abort);
      controller.abort();
      conversation.close();
    }
  }
  resumeCommand(session: Session): string[] {
    return [
      ...(session.nativeId
        ? [this.command ?? 'claude', '--resume', session.nativeId]
        : [this.command ?? 'claude']),
      ...(session.settings ? ['--model', session.settings.model] : []),
      ...((session.executionPolicy ? executionNativePolicy(session) : session.approvalPolicy)
        ? [
            '--permission-mode',
            (session.executionPolicy ? executionNativePolicy(session) : session.approvalPolicy)!,
          ]
        : []),
      ...(session.executionPolicy?.preset === 'quiet' ? ['--dangerously-skip-permissions'] : []),
      ...(session.executionPolicy?.boundary !== undefined &&
      session.executionPolicy.boundary !== 'inherit'
        ? [
            '--settings',
            JSON.stringify({
              sandbox: {
                enabled: session.executionPolicy.boundary === 'sandbox',
                ...(session.executionPolicy.boundary === 'sandbox'
                  ? { failIfUnavailable: true, allowUnsandboxedCommands: false }
                  : {}),
              },
            }),
          ]
        : []),
      ...(agentInstructions(session)
        ? ['--append-system-prompt', agentInstructions(session)!]
        : []),
      ...(session.settings?.effort ? ['--effort', session.settings.effort] : []),
    ];
  }
  async models(session: Session, signal: AbortSignal): Promise<AgentModel[]> {
    signal.throwIfAborted();
    const controller = new AbortController();
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => {
      release = resolve;
    });
    async function* noMessages(): AsyncGenerator<never> {
      await waiting;
    }
    const conversation = this.queryRuntime({
      prompt: noMessages(),
      options: {
        ...nativeClaudeOptions(session.workspace, this.command, this.secretKeys),
        abortController: controller,
        persistSession: false,
        tools: [],
        mcpServers: {},
        strictMcpConfig: true,
        settings: { disableAllHooks: true },
      },
    });
    let rejectAbort!: (reason: unknown) => void;
    const cancelled = new Promise<never>((_, reject) => {
      rejectAbort = reject;
    });
    const abort = () => {
      controller.abort();
      release();
      rejectAbort(new Error('模型查询已取消'));
      conversation.close();
    };
    signal.addEventListener('abort', abort, { once: true });
    try {
      if (!conversation.supportedModels) throw new Error('Claude SDK 不支持模型能力查询');
      const models = await Promise.race([conversation.supportedModels(), cancelled]);
      return models.map((m) => ({
        id: m.value,
        label: m.displayName,
        efforts: m.supportsEffort
          ? (m.supportedEffortLevels ?? []).map((id) => ({ id, label: id }))
          : [],
      }));
    } finally {
      signal.removeEventListener('abort', abort);
      controller.abort();
      release();
      conversation.close();
    }
  }
  async run({ session, text, hooks, signal, taskBridge, priorPlan }: AgentRun): Promise<void> {
    signal.throwIfAborted();
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal.addEventListener('abort', abort, { once: true });
    let interactionTimeout: InteractionTimeoutError | undefined;
    const ask: AgentRun['hooks']['ask'] = async (request, requestSignal) => {
      try {
        return await hooks.ask(request, requestSignal);
      } catch (error) {
        if (error instanceof InteractionTimeoutError) {
          // The SDK serializes callback failures into control responses. Keep
          // the original error locally and stop the turn before it can continue.
          interactionTimeout ??= error;
          controller.abort(error);
        }
        throw error;
      }
    };
    const quietSandbox =
      session.executionPolicy?.preset === 'quiet' && session.executionPolicy.boundary === 'sandbox';
    const riskBased = approvalControlMode(session) === 'risk-based';
    const grantedRules = (riskBased ? [] : this.grants.values(session)).flatMap((value) =>
      (
        value as {
          updates: Extract<
            import('@anthropic-ai/claude-agent-sdk').PermissionUpdate,
            { type: 'addRules' }
          >[];
        }
      ).updates.flatMap((p) =>
        p.rules.map((r) => (r.ruleContent ? `${r.toolName}(${r.ruleContent})` : r.toolName)),
      ),
    );
    let emitted = false,
      completed = false,
      capturedNativeId = false;
    const toolNames = new Map<string, string>();
    const plans = new ClaudePlans(priorPlan);
    let inputAccepted = false;
    const acceptInput = (evidence: string) => {
      if (inputAccepted) return;
      inputAccepted = true;
      hooks.inputAccepted?.({ nativeId: session.nativeId, evidence });
    };
    let validatedEffort: 'low' | 'medium' | 'high' | 'xhigh' | 'max' | undefined;
    if (session.settings?.effort) {
      const parsed = z
        .enum(['low', 'medium', 'high', 'xhigh', 'max'])
        .safeParse(session.settings.effort);
      if (!parsed.success) throw new AgentPreflightError('Claude 不支持所选思考深度；本轮未发送。');
      validatedEffort = parsed.data;
    }
    let validatedPermissionMode:
      'default' | 'acceptEdits' | 'dontAsk' | 'plan' | 'bypassPermissions' | 'auto' | undefined;
    const rawPermissionMode = controlledNativePolicy(session) ?? session.approvalPolicy;
    if (rawPermissionMode) {
      const parsed = z
        .enum(['default', 'acceptEdits', 'dontAsk', 'plan', 'bypassPermissions', 'auto'])
        .safeParse(rawPermissionMode);
      if (!parsed.success) throw new AgentPreflightError('Claude 不支持所选审批模式；本轮未发送。');
      validatedPermissionMode = parsed.data;
    }
    hooks.input?.({
      text,
      nativeId: session.nativeId,
      instructions: agentInstructions(session),
      instructionMode: 'claude-append',
    });
    const conversation = this.queryRuntime({
      prompt: text,
      options: {
        ...nativeClaudeOptions(session.workspace, this.command, this.secretKeys),
        includePartialMessages: true,
        ...(agentInstructions(session)
          ? {
              systemPrompt: {
                type: 'preset' as const,
                preset: 'claude_code' as const,
                append: agentInstructions(session),
              },
            }
          : {}),
        ...(session.nativeId ? { resume: session.nativeId } : {}),
        ...(session.settings
          ? {
              model: session.settings.model,
              ...(validatedEffort ? { effort: validatedEffort } : {}),
            }
          : {}),
        abortController: controller,
        ...(taskBridge
          ? {
              mcpServers: {
                [TASK_MCP_SERVER]: {
                  type: 'http' as const,
                  url: taskBridge.url,
                  headers: { Authorization: `Bearer ${taskBridge.token}` },
                },
              },
            }
          : {}),
        ...(validatedPermissionMode ? { permissionMode: validatedPermissionMode } : {}),
        ...(session.executionPolicy?.preset === 'quiet'
          ? { allowDangerouslySkipPermissions: true }
          : {}),
        ...(session.executionPolicy?.boundary === 'sandbox'
          ? { sandbox: { enabled: true, failIfUnavailable: true, allowUnsandboxedCommands: false } }
          : session.executionPolicy?.boundary === 'unrestricted'
            ? { sandbox: { enabled: false } }
            : {}),
        ...(grantedRules.length ? { allowedTools: [...new Set(grantedRules)] } : {}),
        ...(riskBased || quietSandbox
          ? {
              hooks: {
                PreToolUse: [{ hooks: [fileBoundaryGuard(session.workspace, quietSandbox)] }],
              },
            }
          : {}),
        canUseTool: async (tool, input, options) => {
          acceptInput('SDK tool request');
          if (
            taskBridge &&
            options.mcpServer?.source === 'sdk' &&
            options.mcpServer.name === TASK_MCP_SERVER &&
            !options.decisionReason &&
            isTaskBridgeToolName(tool)
          )
            return { behavior: 'allow', updatedInput: input };
          if (tool === 'AskUserQuestion') {
            const parsed = questionInput.parse(input);
            const answer = await ask(
              {
                kind: 'question',
                title: 'Claude Code 需要你的回答',
                detail: '',
                questions: parsed.questions.map((q, index) => ({
                  id: String(index + 1),
                  question: q.question,
                  options: q.options?.map((o) => o.label),
                  descriptions: q.options?.map((o) => o.description ?? ''),
                  multiSelect: q.multiSelect ?? false,
                  allowOther: true,
                })),
              },
              AbortSignal.any([signal, options.signal]),
            );
            if (!('answers' in answer))
              return { behavior: 'deny', message: 'User did not answer.' };
            return {
              behavior: 'allow',
              updatedInput: {
                ...input,
                answers: Object.fromEntries(
                  parsed.questions.map((q, index) => [
                    q.question,
                    (answer.answers[String(index + 1)] ?? []).join(', '),
                  ]),
                ),
              },
            };
          }
          // Only native allow-rule proposals are eligible; no mode/config changes.
          const suggestions = options.suggestions ?? [];
          const updates =
            suggestions.length &&
            suggestions.every(
              (p) => p.type === 'addRules' && p.behavior === 'allow' && p.rules.length,
            )
              ? suggestions
                  .filter(
                    (p): p is Extract<typeof p, { type: 'addRules' }> => p.type === 'addRules',
                  )
                  .map((p) => ({ ...p, destination: 'session' as const }))
              : [];
          const proposal = { tool, updates },
            signalForTool = AbortSignal.any([signal, options.signal]);
          signalForTool.throwIfAborted();
          const presentation = approvalPresentation(
            {
              ...input,
              ...(options.blockedPath ? { blockedPath: options.blockedPath } : {}),
              ...(options.decisionReason ? { decisionReason: options.decisionReason } : {}),
              ...(updates.length ? { sessionPermissionRules: updates } : {}),
            },
            session.workspace,
            false,
            tool === 'Bash',
            tool,
          );
          const answer = await ask(
            {
              kind: 'approval',
              approvalEvidence: {
                ...approvalEvidence(
                  'claude',
                  options.toolUseID,
                  tool === 'Bash'
                    ? 'command'
                    : tool === 'Read'
                      ? 'read'
                      : ['Edit', 'Write', 'MultiEdit'].includes(tool)
                        ? 'edit'
                        : 'unknown',
                  {
                    ...input,
                    cwd: typeof input.cwd === 'string' && input.cwd ? input.cwd : session.workspace,
                  },
                  options.toolUseID,
                  tool,
                ),
                nativeScopedRule: updates.length > 0,
                ...(options.blockedPath
                  ? { requireHuman: '原生报告受限路径，需人工确认。' }
                  : options.decisionReason &&
                      /enforce|forced|deny|blocked|policy/i.test(options.decisionReason)
                    ? { requireHuman: '原生权限规则要求人工确认。' }
                    : {}),
              },
              title: `Claude Code 请求使用 ${tool}`,
              ...presentation,
              approvalOptions: approvalChoices(updates.length > 0, true),
            },
            signalForTool,
          );
          signalForTool.throwIfAborted();
          const action = approvalAction(answer);
          if (action === 'session' && !updates.length)
            throw Error('此请求没有可用于本会话授权的原生规则');
          if (action === 'session') this.grants.add(session, proposal);
          hooks.approvalResult?.(options.toolUseID, 'native_unconfirmed');
          return action === 'allow' || action === 'session'
            ? {
                behavior: 'allow',
                updatedInput: input,
                ...(action === 'session' ? { updatedPermissions: updates } : {}),
                decisionClassification: action === 'session' ? 'user_permanent' : 'user_temporary',
              }
            : {
                behavior: 'deny',
                message: 'The user denied this tool request.',
                ...(action === 'cancel' ? { interrupt: true } : {}),
                decisionClassification: 'user_reject',
              };
        },
      },
    });
    try {
      for await (const message of conversation) {
        signal.throwIfAborted();
        controller.signal.throwIfAborted();
        if (
          message.session_id === session.nativeId &&
          (message.type === 'assistant' || message.type === 'stream_event')
        )
          hooks.outputActivity?.();
        if (
          message.type === 'stream_event' &&
          message.session_id === session.nativeId &&
          !message.parent_tool_use_id &&
          message.event?.type === 'content_block_delta'
        ) {
          const { delta } = message.event;
          if (delta?.type === 'text_delta' && typeof delta.text === 'string' && delta.text)
            hooks.streamDelta?.({ kind: 'text', delta: delta.text });
          else if (
            delta?.type === 'thinking_delta' &&
            typeof delta.thinking === 'string' &&
            delta.thinking
          )
            hooks.streamDelta?.({ kind: 'reasoning', delta: delta.thinking });
        }
        if (
          !capturedNativeId &&
          ((message.type === 'system' && message.subtype === 'init') || message.type === 'result')
        ) {
          hooks.nativeId(message.session_id);
          if (message.type === 'system' && message.subtype === 'init') {
            if (
              session.executionPolicy &&
              session.executionPolicy.preset !== 'inherit' &&
              message.permissionMode !== executionNativePolicy(session)
            )
              throw Error('Claude 未确认所选权限模式；本轮已停止，请检查原生版本和组织策略。');
            hooks.approvalState?.({
              agent: 'claude',
              nativeId: message.session_id,
              policy: message.permissionMode,
              ...(session.executionPolicy ? { verification: 'native-reported' as const } : {}),
            });
          }
          capturedNativeId = true;
        }
        if (
          (message.type === 'assistant' || message.type === 'result') &&
          message.session_id === session.nativeId
        )
          acceptInput('SDK ' + message.type + ' message');
        if (
          message.type === 'system' &&
          message.subtype === 'init' &&
          message.session_id === session.nativeId &&
          Array.isArray(message.tools)
        )
          hooks.capabilities?.({
            plans: message.tools.some((name) =>
              ['TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet'].includes(name),
            ),
          });
        if (message.session_id === session.nativeId) {
          const usage = claudeUsage(message);
          if (usage) hooks.usage?.(usage);
        }
        if (message.type === 'assistant') {
          for (const block of message.message.content) {
            if (block.type === 'text' && block.text) {
              hooks.text(block.text);
              emitted = true;
            } else if (block.type === 'tool_use') {
              toolNames.set(block.id, block.name);
              const input = block.input as Record<string, unknown> | undefined;
              if (
                !message.parent_tool_use_id &&
                message.session_id === session.nativeId &&
                plans.use(block.id, block.name, input)
              )
                hooks.capabilities?.({ plans: true });
              if (hooks.tool)
                hooks.tool({
                  id: block.id,
                  name: block.name,
                  status: 'running',
                  input: toolText(input?.command ?? block.input),
                });
              else hooks.activity(block.name);
            }
          }
        } else if (message.type === 'user' && Array.isArray(message.message.content)) {
          for (const block of message.message.content)
            if (block.type === 'tool_result' && toolNames.has(block.tool_use_id)) {
              const output =
                typeof block.content === 'string'
                  ? block.content
                  : Array.isArray(block.content)
                    ? block.content
                        .filter((b) => b.type === 'text')
                        .map((b) => ('text' in b ? b.text : ''))
                        .join('\n')
                    : '';
              hooks.tool?.({
                id: block.tool_use_id,
                name: toolNames.get(block.tool_use_id)!,
                status: block.is_error ? 'failed' : 'completed',
                output,
              });
              const count = message.message.content.filter((b) => b.type === 'tool_result').length;
              let structured = count === 1 ? message.tool_use_result : undefined;
              if (structured === undefined)
                try {
                  structured = JSON.parse(output);
                } catch {}
              const plan = plans.result(block.tool_use_id, !!block.is_error, structured);
              if (plan) hooks.plan?.(plan);
            }
        } else if (message.type === 'result') {
          if (message.subtype !== 'success') throw new Error(message.errors.join('\n'));
          if (message.is_error) throw new Error(message.result);
          if (!emitted && message.result) hooks.text(message.result);
          completed = true;
        }
      }
      controller.signal.throwIfAborted();
      if (!completed) throw new Error('Claude Code 连接关闭，未收到本轮完成事件。');
    } catch (error) {
      throw interactionTimeout ?? error;
    } finally {
      signal.removeEventListener('abort', abort);
      conversation.close();
    }
  }
}
