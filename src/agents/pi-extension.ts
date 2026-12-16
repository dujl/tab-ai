import { protectedApprovalPatterns } from '../core/approval-paths.js';
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { approvalEvidence } from './approval-evidence.js';
import { approvalChoices } from '../core/approval-decisions.js';
import { sameWorkspace } from '../core/session-workspace.js';
import type { AgentHooks, AgentRun } from '../core/types.js';
import type { PiEvent, PiRpc } from './pi-rpc.js';
import { redactToolText } from '../core/tool-privacy.js';

const serverName = 'tab_ai_tasks';
const namePrefix = 'mcp__tab_ai_tasks__';
const requiredTools = [
  'task_list',
  'task_create',
  'task_progress',
  'task_report',
  'task_review',
  'task_report_read',
  'task_experience',
  'task_cancel',
  'topic_report',
].map((name) => namePrefix + name);

const payloadSchema = z.discriminatedUnion('type', [
  z.object({
    type: z.literal('ready'),
    tools: z.array(z.string()),
    uid: z.number().int().optional(),
  }),
  z.object({
    type: z.literal('approval'),
    requestId: z.string().uuid(),
    toolId: z.string().min(1),
    tool: z.string().min(1),
    cwd: z.string(),
    nativeId: z.string(),
    input: z.record(z.string(), z.unknown()),
  }),
  z.object({ type: z.literal('receipt'), requestId: z.string().uuid(), allowed: z.boolean() }),
]);
type Payload = z.infer<typeof payloadSchema>;

export class PiRunExtension {
  private readonly marker = 'tab-ai-pi:' + randomBytes(24).toString('hex');
  private readonly command = 'tab-ai-check-' + randomBytes(12).toString('hex');
  private readonly probe;
  private ready?: Extract<Payload, { type: 'ready' }>;
  private decisions = new Map<string, { toolId: string; tool: string; allowed?: boolean }>();
  private denied = new Set<string>();

  constructor(
    private readonly taskBridge?: AgentRun['taskBridge'],
    private readonly expectedUid?: number,
  ) {
    this.probe = taskBridge?.discoveryProbe?.();
  }

  source(): string {
    const bridge = this.taskBridge;
    const config = {
      marker: this.marker,
      command: this.command,
      serverName,
      readOnlyTools: bridge
        ? ['task_list', 'task_report_read', 'task_experience'].map((tool) => namePrefix + tool)
        : [],
      requiredTools: bridge ? requiredTools : [],
      bridge: bridge && {
        url: bridge.url,
        headers: {
          Authorization: 'Bearer ' + bridge.token,
          ...(this.probe ? { 'X-Tab-AI-Discovery': this.probe.id } : {}),
        },
        exposure: 'direct',
      },
    };
    return `import { randomUUID } from 'node:crypto';
import { realpathSync,lstatSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

const config = ${JSON.stringify(config)};
const protectedPaths=[${protectedApprovalPatterns.map((pattern) => pattern.toString()).join(',')}];
const localReadTools = new Set(['read']);
function isWorkspaceRead(event, cwd) {
  if (!localReadTools.has(event.toolName)) return false;
  const path = event.input.path ?? '.';
  if (typeof path !== 'string' || path.startsWith('~') || path.startsWith('@')) return false;
  try {
    const root = realpathSync(cwd);
    if(path.split(sep).includes('..'))return false;
    const target=resolve(root,path);
    const stat=lstatSync(target);
    if(!stat.isFile()||stat.nlink!==1||realpathSync(target)!==target)return false;
    const rel = relative(root,target);
    return rel !== '..' && !rel.startsWith('..' + sep) && !isAbsolute(rel) &&
      !protectedPaths.some(pattern=>pattern.test(target));
  } catch { return false; }
}
function lock(value) {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) lock(child);
    Object.freeze(value);
  }
}
export default function (pi) {
  if (config.bridge) pi.registerMcpServer(config.serverName, config.bridge);
  let ready = false;
  pi.registerCommand(config.command, {
    handler: async (_args, ctx) => {
      const deadline = Date.now() + 8000;
      while (Date.now() < deadline && !config.requiredTools.every((name) => pi.getActiveTools().includes(name))) {
        await delay(100);
      }
      const tools = pi.getActiveTools();
      ready = config.requiredTools.every((name) => tools.includes(name));
      ctx.ui.notify(config.marker + JSON.stringify({ type: 'ready', tools: tools.filter((name) => config.requiredTools.includes(name)), uid: process.geteuid?.() }));
    },
  });
  pi.on('tool_call', async (event, ctx) => {
    if (!ready) return { block: true, reason: 'tab-ai 尚未核验此执行轮的工具。' };
    if (isWorkspaceRead(event, ctx.cwd) || config.readOnlyTools.includes(event.toolName)) return;
    const requestId = randomUUID();
    const input = event.input;
    lock(input);
    Object.defineProperty(event, 'input', { value: input, writable: false, configurable: false, enumerable: true });
    const request = { type: 'approval', requestId, toolId: event.toolCallId, tool: event.toolName, nativeId: ctx.sessionManager.getSessionFile(), cwd: ctx.cwd, input };
    const response = await ctx.ui.input(config.marker, JSON.stringify(request), { signal: ctx.signal });
    const allowed = response === requestId && !ctx.signal?.aborted;
    ctx.ui.notify(config.marker + JSON.stringify({ type: 'receipt', requestId, allowed }));
    if (!allowed) return { block: true, reason: 'tab-ai：本次工具调用未获批准。' };
  });
}
`;
  }

  async verify(rpc: PiRpc): Promise<void> {
    const catalog = z.object({
      commands: z.array(z.object({ name: z.string(), source: z.string() })),
    });
    const result = catalog.safeParse(await rpc.request('get_commands'));
    if (
      !result.success ||
      !result.data.commands.some(
        (entry) => entry.name === this.command && entry.source === 'extension',
      )
    )
      throw new Error('Pi 执行前审批扩展未加载，无法启动任务。');
    const checked = z
      .object({ disposition: z.literal('handled') })
      .safeParse(await rpc.request('prompt', { message: '/' + this.command }, 12_000));
    if (!checked.success || !this.ready)
      throw new Error('Pi 执行前审批扩展未完成核验，无法启动任务。');
    if (this.expectedUid !== undefined && this.ready.uid !== this.expectedUid)
      throw new Error('未核验 Pi 工作进程使用配置的低权限系统账号。');
    if (
      this.taskBridge &&
      (!requiredTools.every((name) => this.ready!.tools.includes(name)) || !this.probe?.seen())
    )
      throw new Error(
        'Pi 未确认 tab-ai MCP 任务工具可用。请检查 Pi 内置 MCP 和同名 tab_ai_tasks 配置。',
      );
  }

  close() {
    this.probe?.close();
  }

  isBlocked(toolId: string): boolean {
    return this.denied.has(toolId);
  }

  handles(event: PiEvent): boolean {
    return (
      event.type === 'extension_ui_request' &&
      (event.title === this.marker ||
        (typeof event.message === 'string' && event.message.startsWith(this.marker)))
    );
  }

  async handle(
    rpc: PiRpc,
    event: PiEvent,
    expected: { nativeId: string; workspace: string },
    signal: AbortSignal,
    hooks: AgentHooks,
    bindSession: () => boolean,
  ): Promise<void> {
    const notice =
      typeof event.message === 'string' && event.message.startsWith(this.marker)
        ? event.message.slice(this.marker.length)
        : undefined;
    const encoded = notice ?? event.placeholder;
    let payload: Payload | undefined;
    if (typeof encoded === 'string' && encoded.length <= 1_000_000) {
      try {
        const parsed = payloadSchema.safeParse(JSON.parse(encoded));
        if (parsed.success) payload = parsed.data;
      } catch {}
    }
    if (notice !== undefined) {
      if (event.method !== 'notify') return;
      if (!this.ready && payload?.type === 'ready') this.ready = payload;
      if (payload?.type === 'receipt') {
        const decision = this.decisions.get(payload.requestId);
        if (decision && decision.allowed === payload.allowed) {
          if (payload.allowed)
            hooks.tool?.({ id: decision.toolId, name: decision.tool, status: 'running' });
          hooks.approvalResult?.(payload.requestId, 'native_accepted');
        }
      }
      return;
    }

    if (typeof event.id !== 'string' || event.method !== 'input') return;
    let allowed = false;
    let decidedId: string | undefined;
    const valid =
      payload?.type === 'approval' &&
      this.ready &&
      payload.nativeId === expected.nativeId &&
      sameWorkspace(payload.cwd, expected.workspace) &&
      !this.decisions.has(payload.requestId) &&
      bindSession();
    if (valid && payload?.type === 'approval') {
      const { requestId, tool, toolId, cwd, input } = payload;
      this.decisions.set(requestId, { toolId, tool });
      const kind = /^(bash|powershell)$/.test(tool)
        ? 'command'
        : /^(edit|write)$/.test(tool)
          ? 'edit'
          : /^(read|grep|find|ls)$/.test(tool)
            ? 'read'
            : 'unknown';
      const { command, path, ...args } = input;
      const detail = redactToolText({ tool, cwd, command, path, ...args }, 12_000);
      const operation = redactToolText(tool, 100);
      hooks.tool?.({ id: toolId, name: tool, status: 'waiting' });
      const answer = await hooks
        .ask(
          {
            kind: 'approval',
            title: `Pi 请求执行 ${operation}`,
            detail,
            approvalSummary: {
              operation: `Pi 请求执行 ${operation}`,
              facts: [
                { label: '工作目录', value: redactToolText(cwd, 200) },
                ...(typeof command === 'string'
                  ? [{ label: '命令', value: redactToolText(command, 400) }]
                  : []),
                ...(typeof path === 'string'
                  ? [{ label: '目标路径', value: redactToolText(path, 300) }]
                  : []),
                ...(typeof command !== 'string' &&
                typeof path !== 'string' &&
                Object.keys(args).length
                  ? [{ label: '操作明细', value: redactToolText(args, 400) }]
                  : []),
              ],
            },
            approvalOptions: approvalChoices(false, true),
            approvalEvidence: approvalEvidence(
              'pi',
              requestId,
              kind,
              { ...input, cwd },
              toolId,
              tool,
            ),
            approvalContext: {
              label: 'Pi 执行前确认',
              description: '仅授权这次工具调用及其当前参数。',
            },
          },
          signal,
        )
        .catch(() => undefined);
      allowed =
        !!answer &&
        'allow' in answer &&
        answer.allow &&
        !answer.cancel &&
        (!answer.scope || answer.scope === 'once') &&
        !signal.aborted;
      this.decisions.get(requestId)!.allowed = allowed;
      if (!allowed) {
        this.denied.add(toolId);
        if (!signal.aborted) hooks.tool?.({ id: toolId, name: tool, status: 'blocked' });
      }
      decidedId = requestId;
    }
    if (!signal.aborted) {
      rpc.send({
        type: 'extension_ui_response',
        id: event.id,
        ...(allowed && payload?.type === 'approval'
          ? { value: payload.requestId }
          : { cancelled: true }),
      });
      if (decidedId) hooks.approvalResult?.(decidedId, 'native_submitted');
    }
  }
}
