import { TASK_MCP_SERVER } from '../brand.js';
import { agentInstructions } from '../core/channel-instructions.js';
import type { ExecutionPolicy } from '../core/execution-policy.js';
import type { Session } from '../core/types.js';
import { presetLabels } from '../web/public/approval-labels.js';

export type AgentKind = keyof typeof AGENT_DESCRIPTORS;

export interface AgentDescriptor<Id extends string = AgentKind> {
  readonly id: Id;
  readonly displayName: string;
  readonly aliases: readonly string[];
  readonly defaultExecutionPolicy?: ExecutionPolicy;
  readonly manualApprovalPolicy: string;
  readonly usesAppServer?: boolean;
  readonly manualApprovalOnly?: boolean;
  readonly skipPermissionsInQuietMode?: boolean;
  readonly resumeWithInstructionsError?: string;
  // Modes stored by the legacy approval API that need a native equivalent.
  readonly legacyApprovalOverrides?: Readonly<Record<string, string>>;
  // Static adapter support. Runtime discovery may narrow these capabilities.
  readonly supports: {
    readonly plans: boolean;
    readonly compact: boolean;
    readonly loops: boolean;
    readonly nativeUsageHistory: boolean;
    readonly nativeResume: boolean;
    readonly sandbox: boolean;
    readonly autoReview: boolean;
  };
  readonly envKeysToPreserve?: readonly string[];
  readonly envKeysToStrip: readonly string[];
  readonly envPrefixesToStrip: readonly string[];
  readonly approvalAutomationTag?: string;
  approvalModes(): { id: string; label: string; description: string }[];
  mapExecutionNativePolicy(policy?: ExecutionPolicy): string | undefined;
  mapExecutionSandbox(
    policy?: ExecutionPolicy,
  ): 'read-only' | 'workspace-write' | 'danger-full-access' | undefined;
  mapExecutionReviewer(policy?: ExecutionPolicy): 'auto_review' | 'user' | undefined;
  taskToolName(toolName: string): string;
  resumeIdentityLines(session: Session): string[];
}

function nativeMode() {
  return {
    id: 'native',
    label: presetLabels.inherit,
    description: '不覆盖原生 Agent 的审批设置，实际行为由原生配置及组织要求决定。',
  };
}
function appServerModes(name: string) {
  return [
    nativeMode(),
    {
      id: 'untrusted',
      label: '审慎审批：不可信命令需确认',
      description: `由 ${name} 判断可信命令，其余命令申请审批；不是所有工具每次必问。仅在当前原生版本声明支持时使用。`,
    },
    {
      id: 'on-request',
      label: presetLabels.ask,
      description: `${name} 在需要额外权限时申请审批；已获准范围内的操作直接执行。`,
    },
    {
      id: 'on-request-auto-review',
      label: presetLabels['native-auto'],
      description: `本会话的额外权限申请由 ${name} 自动审查，按风险与用户授权批准或拒绝，减少人工确认；不是全部允许。可能增加模型用量，需原生版本支持。`,
    },
    {
      id: 'never',
      label: presetLabels.quiet,
      description:
        '不弹出工具权限审批；超出现有权限的操作不能通过询问获得批准。不是允许所有，也不扩大沙箱权限。',
    },
  ];
}
function claudeModes() {
  return [
    nativeMode(),
    {
      id: 'default',
      label: '原生默认审批',
      description: '由 Claude Code 的原生权限规则判断是否需要确认。',
    },
    {
      id: 'acceptEdits',
      label: '自动允许文件编辑',
      description: '原生自动批准文件编辑，其他工具仍按权限规则处理。',
    },
    {
      id: 'dontAsk',
      label: '不询问：未预授权则拒绝',
      description: '未预先授权的操作拒绝执行，不代表允许所有工具。',
    },
    {
      id: 'plan',
      label: '规划模式',
      description: '优先调研与制定实现方案，执行实际修改前先确认。',
    },
  ];
}
function agyModes() {
  return [
    nativeMode(),
    {
      id: 'default',
      label: '原生默认审批',
      description: '由 Antigravity CLI 按原生规则在修改文件和执行命令前申请确认。',
    },
    {
      id: 'accept-edits',
      label: '自动允许文件编辑',
      description: '自动批准工作区内的文件修改，执行终端命令仍按原生规则询问确认。',
    },
    {
      id: 'auto',
      label: presetLabels['native-auto'],
      description:
        '由 Antigravity CLI 原生策略自动处理；框架不把这个模式解释为高风险必经人工，实际边界由原生配置决定。',
    },
    {
      id: 'plan',
      label: '规划模式',
      description: '优先调研与制定实现方案，执行实际修改前先确认。',
    },
  ];
}
function piModes() {
  return [
    {
      id: 'on-request',
      label: presetLabels.ask,
      description: '可按范围授权或选择风险分级，未识别工具仍需确认。',
    },
  ];
}
const shellArg = (value: string) =>
  /^[a-zA-Z0-9_-]+$/.test(value) ? value : `'${value.replaceAll("'", "'\\''")}'`;

function resumeLines(
  session: Session,
  command: (nativeId: string) => string,
  withInstructions = `保持附加指令的终端恢复：tab-ai native ${session.id}`,
  notes: string[] = [],
): string[] {
  if (!session.nativeId) return [];
  return [
    agentInstructions(session)
      ? withInstructions
      : `本机原生恢复：${command(shellArg(session.nativeId))}`,
    ...notes,
    '在此工作区、同一本机用户和原生配置下运行；会话运行中须先停止任务并交还原生终端。',
  ];
}

function modelOptions({ settings }: Session) {
  return settings ? ` --model ${shellArg(settings.model)}` : '';
}
function effortOptions({ settings }: Session) {
  return settings?.effort ? ` --effort ${shellArg(settings.effort)}` : '';
}

function appServerResume(
  session: Session,
  command: string,
  providerOptions = '',
  defaultEffort?: string,
) {
  return resumeLines(session, (id) => {
    const effort = session.settings?.effort ?? defaultEffort;
    let options = modelOptions(session) + providerOptions;
    if (session.settings && effort)
      options += ` -c ${shellArg(`model_reasoning_effort=${JSON.stringify(effort)}`)}`;
    return `${command} resume ${id} --cd ${shellArg(session.workspace)}${options}`;
  });
}

const common = {
  envPrefixesToStrip: [],
  supports: {
    plans: true,
    compact: true,
    loops: false,
    nativeUsageHistory: false,
    nativeResume: true,
    sandbox: false,
    autoReview: false,
  },
  mapExecutionNativePolicy: () => undefined,
  mapExecutionSandbox: () => undefined,
  mapExecutionReviewer: () => undefined,
  taskToolName: (name: string) => name,
} as const;

const appServer = {
  ...common,
  usesAppServer: true,
  legacyApprovalOverrides: { 'on-request-auto-review': 'on-request', 'auto-allow': 'on-request' },
  manualApprovalPolicy: 'on-request',
  supports: {
    ...common.supports,
    loops: true,
    nativeUsageHistory: true,
    sandbox: true,
    autoReview: true,
  },
  defaultExecutionPolicy: { version: 1, preset: 'risk', boundary: 'workspace' },
  mapExecutionNativePolicy(policy?: ExecutionPolicy) {
    if (!policy || policy.preset === 'inherit') return undefined;
    return policy.preset === 'quiet' ? 'never' : 'on-request';
  },
  mapExecutionSandbox(policy?: ExecutionPolicy) {
    switch (policy?.boundary) {
      case 'read-only':
        return 'read-only';
      case 'workspace':
        return 'workspace-write';
      case 'unrestricted':
        return 'danger-full-access';
    }
  },
  mapExecutionReviewer(policy?: ExecutionPolicy) {
    if (!policy || policy.preset === 'inherit') return undefined;
    return policy.preset === 'native-auto' ? 'auto_review' : 'user';
  },
} as const satisfies Partial<AgentDescriptor<string>>;

export const AGENT_DESCRIPTORS = {
  codex: {
    ...appServer,
    id: 'codex',
    displayName: 'Codex',
    aliases: ['codex'],
    envKeysToStrip: ['CODEX_SESSION_ID', 'CODEX_THREAD_ID', 'CODEX_TOOL_CALL_ID'],
    approvalAutomationTag: 'codex-command-file',
    approvalModes: () => appServerModes('Codex'),
    resumeIdentityLines: (session) => appServerResume(session, 'codex'),
  },
  claude: {
    ...common,
    id: 'claude',
    displayName: 'Claude Code',
    aliases: ['claude', 'claudecode'],
    manualApprovalPolicy: 'default',
    skipPermissionsInQuietMode: true,
    supports: { ...common.supports, sandbox: true },
    envKeysToStrip: ['CLAUDECODE', 'CLAUDE_CODE_SESSION_ID'],
    approvalModes: claudeModes,
    mapExecutionNativePolicy(policy) {
      if (!policy || policy.preset === 'inherit') return undefined;
      if (policy.preset === 'risk') return 'acceptEdits';
      return policy.preset === 'quiet'
        ? 'bypassPermissions'
        : policy.preset === 'native-auto'
          ? 'auto'
          : 'default';
    },
    resumeIdentityLines: (session) =>
      resumeLines(
        session,
        (id) => `claude --resume ${id}${modelOptions(session)}${effortOptions(session)}`,
      ),
  },
  opencode: {
    ...common,
    id: 'opencode',
    displayName: 'OpenCode',
    aliases: ['opencode'],
    manualApprovalPolicy: 'native',
    envKeysToStrip: [],
    envPrefixesToStrip: ['OPENCODE_'],
    // Preserve native profiles and their permission rules before applying per-run overrides.
    envKeysToPreserve: ['OPENCODE_CONFIG', 'OPENCODE_CONFIG_DIR', 'OPENCODE_CONFIG_CONTENT'],
    resumeWithInstructionsError:
      '此 OpenCode 会话使用通道背景或附加指令；当前原生终端没有等价的逐轮 system 参数。请在 tab-ai 中继续，以保持指令一致。',
    approvalModes: () => [nativeMode()],
    resumeIdentityLines: (session) =>
      resumeLines(
        session,
        (id) => `opencode --session ${id}${modelOptions(session)}`,
        '此会话的通道背景和附加指令由 tab-ai 逐轮传入；请在 tab-ai 中恢复以保持一致。',
        session.settings?.effort
          ? ['OpenCode 原生终端的思考档位请在终端中确认；此版本 CLI 未提供 TUI 的 --variant 参数。']
          : [],
      ),
  },
  traecli: {
    ...appServer,
    id: 'traecli',
    displayName: 'TRAE CLI',
    aliases: ['traecli', 'traexcli', 'traex'],
    defaultExecutionPolicy: { ...appServer.defaultExecutionPolicy },
    envKeysToStrip: ['TRAECLI_THREAD_ID', 'TRAECLI_SESSION_INBOX', 'TRAECLI_SESSION_ID'],
    approvalAutomationTag: 'traecli-command-file',
    approvalModes: () => appServerModes('TRAE CLI'),
    resumeIdentityLines(session) {
      let options = '';
      if (session.settings) {
        if (session.settings.provider)
          options += ` -c ${shellArg(`model_provider=${JSON.stringify(session.settings.provider)}`)}`;
        options += ` -c ${shellArg('model_backend_variant=""')}`;
      }
      return appServerResume(session, 'traecli', options, 'none');
    },
  },
  agy: {
    ...common,
    id: 'agy',
    displayName: 'Antigravity CLI',
    aliases: ['agy', 'agycli', 'antigravity', 'antigravitycli'],
    manualApprovalPolicy: 'default',
    skipPermissionsInQuietMode: true,
    supports: { ...common.supports, compact: false, sandbox: true, autoReview: true },
    envKeysToStrip: [
      'ANTIGRAVITY_CONVERSATION_ID',
      'ANTIGRAVITY_TRAJECTORY_ID',
      'ANTIGRAVITY_LS_ADDRESS',
      'ANTIGRAVITY_CSRF_TOKEN',
      'ANTIGRAVITY_SOURCE_METADATA',
      'ANTIGRAVITY_AGENTAPI_EXE',
      'ANTIGRAVITY_AGENT',
      'ANTIGRAVITY_LS_VERSION',
      'ANTIGRAVITY_PROJECT_ID',
    ],
    approvalAutomationTag: 'agy-command-file',
    approvalModes: agyModes,
    legacyApprovalOverrides: { 'auto-allow': 'default' },
    resumeWithInstructionsError:
      '此 Antigravity CLI 会话使用通道背景或附加指令；当前原生终端没有等价的附加系统提示参数。请在 tab-ai 中继续，以保持指令一致。',
    mapExecutionNativePolicy(policy) {
      if (!policy || policy.preset === 'inherit') return undefined;
      return policy.preset === 'native-auto' ? 'auto' : 'default';
    },
    resumeIdentityLines(session) {
      const mode =
        session.approvalPolicy && ['accept-edits', 'auto', 'plan'].includes(session.approvalPolicy)
          ? ` --mode ${shellArg(session.approvalPolicy)}`
          : '';
      return resumeLines(
        session,
        (id) => `agy --resume ${id}${modelOptions(session)}${effortOptions(session)}${mode}`,
        '此会话的通道背景和附加指令通过 ACP 附加系统提示传入；当前原生终端无等价参数，请在 tab-ai 中恢复以保持一致。',
      );
    },
  },
  pi: {
    ...common,
    id: 'pi',
    displayName: 'Pi',
    aliases: ['pi', 'piagent', 'picodingagent'],
    manualApprovalPolicy: 'on-request',
    supports: { ...common.supports, plans: false },
    envKeysToStrip: ['PI_SESSION_ID', 'PI_CODING_AGENT_SESSION'],
    envPrefixesToStrip: ['PI_SESSION_', 'PI_RPC_'],
    approvalModes: piModes,
    manualApprovalOnly: true,
    mapExecutionNativePolicy: () => 'on-request',
    taskToolName: (name) => `mcp__${TASK_MCP_SERVER}__${name}`,
    resumeIdentityLines: (session) =>
      resumeLines(
        session,
        () => `tab-ai native ${session.id}`,
        `本机原生恢复：tab-ai native ${session.id}`,
      ),
  },
} as const satisfies Record<string, AgentDescriptor<string>>;

export function agentDescriptor(agent: AgentKind): AgentDescriptor {
  return AGENT_DESCRIPTORS[agent];
}
export function allAgentDescriptors(): readonly AgentDescriptor[] {
  return Object.values(AGENT_DESCRIPTORS);
}

export const appServerAgents = allAgentDescriptors()
  .filter((d) => d.usesAppServer)
  .map((d) => d.id);

const normalize = (name: string) => name.toLowerCase().replace(/[\s_-]/g, '');
export function resolveAgentAlias(name: string): AgentKind | undefined;
export function resolveAgentAlias(
  name: string,
  descriptors?: readonly AgentDescriptor<string>[],
): string | undefined;
export function resolveAgentAlias(
  name: string,
  descriptors: readonly AgentDescriptor<string>[] = allAgentDescriptors(),
): string | undefined {
  const normalized = normalize(name);
  return descriptors.find((d) =>
    [d.id, d.displayName, ...d.aliases].some((alias) => normalize(alias) === normalized),
  )?.id;
}

export function collectStrippedEnvRules(
  descriptors: readonly AgentDescriptor<string>[] = allAgentDescriptors(),
): { keys: Set<string>; prefixes: readonly string[] } {
  return {
    keys: new Set(descriptors.flatMap((d) => d.envKeysToStrip)),
    prefixes: [...new Set(descriptors.flatMap((d) => d.envPrefixesToStrip))],
  };
}
