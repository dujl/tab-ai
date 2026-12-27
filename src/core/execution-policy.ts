import { AGENT_DESCRIPTORS, agentDescriptor } from '../agents/registry.js';
import { presetLabels, boundaryLabels } from '../web/public/approval-labels.js';
import { z } from 'zod';
import { canonicalApprovalPath, insideApprovalRoot } from './approval-paths.js';
import { AgentPreflightError, type AgentKind, type Session } from './types.js';

export const executionPolicySchema = z
  .object({
    version: z.literal(1).default(1),
    preset: z.enum(['inherit', 'ask', 'risk', 'native-auto', 'quiet']),
    boundary: z
      .enum(['inherit', 'read-only', 'workspace', 'sandbox', 'unrestricted'])
      .default('inherit'),
  })
  .strict();
export type ExecutionPolicy = z.infer<typeof executionPolicySchema>;
export const DEFAULT_TRAE_EXECUTION_POLICY = AGENT_DESCRIPTORS.traecli.defaultExecutionPolicy;
export const DEFAULT_CODEX_EXECUTION_POLICY = AGENT_DESCRIPTORS.codex.defaultExecutionPolicy;

export function isSessionPlanMode(
  session: Pick<Session, 'agent' | 'executionPolicy' | 'approvalPolicy'>,
): boolean {
  return session.executionPolicy?.boundary === 'read-only' || session.approvalPolicy === 'plan';
}

export function defaultExecutionPolicyFor(agent: AgentKind): ExecutionPolicy | undefined {
  const policy = agentDescriptor(agent).defaultExecutionPolicy;
  return policy && { ...policy };
}

// The user can opt out of prompts for this session, never for its successor.
export function successorExecutionPolicy(policy?: ExecutionPolicy): ExecutionPolicy | undefined {
  if (!policy) return;
  return {
    ...policy,
    preset: policy.preset === 'quiet' || policy.preset === 'native-auto' ? 'ask' : policy.preset,
    boundary: policy.boundary === 'unrestricted' ? 'inherit' : policy.boundary,
  };
}
export interface TranslatedExecutionPolicy {
  policy?: ExecutionPolicy;
  adjusted: boolean;
  note?: string;
}
export function translateExecutionPolicy(
  source: ExecutionPolicy | undefined,
  caps: ExecutionCapabilities,
): TranslatedExecutionPolicy {
  if (!source) return { policy: undefined, adjusted: false };
  const base = successorExecutionPolicy(source)!;
  // A capability fallback must not restore a privilege stripped above.
  const presetSupported = (preset: ExecutionPolicy['preset']) =>
    preset !== 'quiet' && preset !== 'native-auto' && caps.presets.includes(preset);
  const boundarySupported = (boundary: ExecutionPolicy['boundary']) =>
    boundary !== 'unrestricted' && caps.boundaries.includes(boundary);
  const allowed = (preset: ExecutionPolicy['preset'], boundary: ExecutionPolicy['boundary']) =>
    presetSupported(preset) &&
    boundarySupported(boundary) &&
    !(preset === 'inherit' && boundary !== 'inherit') &&
    !caps.unsupported?.some((u) => u.preset === preset && u.boundary === boundary);

  let preset: ExecutionPolicy['preset'] = base.preset;
  if (!presetSupported(preset)) {
    const fallback = (['ask', 'inherit', ...caps.presets] as ExecutionPolicy['preset'][]).find(
      presetSupported,
    );
    if (!fallback) throw Error('目标 Agent 未报告任何可用执行策略，无法自动转换。' + caps.detail);
    preset = fallback;
  }

  let boundary: ExecutionPolicy['boundary'] = preset === 'inherit' ? 'inherit' : base.boundary;
  if (!boundarySupported(boundary)) {
    const fallback = (['inherit', ...caps.boundaries] as ExecutionPolicy['boundary'][]).find(
      boundarySupported,
    );
    if (!fallback) throw Error('目标 Agent 未报告任何可用执行范围，无法自动转换。' + caps.detail);
    boundary = fallback;
  }

  if (!allowed(preset, boundary)) {
    const candidates: Array<[ExecutionPolicy['preset'], ExecutionPolicy['boundary']]> = [
      [preset, 'inherit'],
      ['ask', 'inherit'],
      ['inherit', 'inherit'],
    ];
    const match = candidates.find(([p, b]) => allowed(p, b));
    if (!match) throw Error('目标 Agent 不支持兼容的执行策略组合，请手动选择策略。' + caps.detail);
    [preset, boundary] = match;
  }

  const result: ExecutionPolicy = { version: 1, preset, boundary };
  const reasons: string[] = [];
  if (result.preset !== source.preset) {
    const fromLabel = executionPresets.find((p) => p.id === source.preset)?.label ?? source.preset;
    const toLabel = executionPresets.find((p) => p.id === result.preset)?.label ?? result.preset;
    if (source.preset === 'quiet' || source.preset === 'native-auto')
      reasons.push(`${fromLabel}不自动继承给新阶段，已调整为${toLabel}`);
    else reasons.push(`目标 Agent 不支持「${fromLabel}」，已调整为「${toLabel}」`);
  }
  if (result.boundary !== source.boundary) {
    const fromLabel =
      executionBoundaries.find((b) => b.id === source.boundary)?.label ?? source.boundary;
    const toLabel =
      executionBoundaries.find((b) => b.id === result.boundary)?.label ?? result.boundary;
    if (source.boundary === 'unrestricted')
      reasons.push('新阶段不继承完全访问权限，已改为' + toLabel);
    else reasons.push(`目标 Agent 不支持「${fromLabel}」，已调整为「${toLabel}」`);
  }
  return {
    policy: result,
    adjusted: reasons.length > 0,
    ...(reasons.length ? { note: reasons.join('；') + '。' } : {}),
  };
}
export interface ExecutionCapabilities {
  /** Plan mode can restrict tools even if the native sandbox is inherited. */
  readOnlyTools?: boolean;
  presets: ExecutionPolicy['preset'][];
  boundaries: ExecutionPolicy['boundary'][];
  unsupported?: Pick<ExecutionPolicy, 'preset' | 'boundary'>[];
  source: string;
  detail: string;
}
export const executionPresets = [
  {
    id: 'inherit',
    label: presetLabels.inherit,
    description: '不覆盖原生审批与执行范围，实际行为由原生配置决定。',
  },
  {
    id: 'ask',
    label: presetLabels.ask,
    description: '由原生判断何时申请权限；送达的请求由用户确认，并非每个工具必问。',
  },
  {
    id: 'risk',
    label: presetLabels.risk,
    description:
      '仅对接管的原生请求分级：核验普通文件操作和只读命令。项目测试与检查需核验禁网沙箱或取得授权，额外权限和信息不足需确认。原生自行放行的动作不保证被拦截。',
  },
  {
    id: 'native-auto',
    label: presetLabels['native-auto'],
    description: '交由原生自动模式审查，可能批准或拒绝，不保证高风险转人工。',
  },
  {
    id: 'quiet',
    label: presetLabels.quiet,
    description:
      '沙箱范围内的删除和脚本等高风险操作也可能直接执行。执行范围另行选择。原生禁止规则、组织限制及交互式提问仍可能生效。',
  },
] as const;
export const executionBoundaries = [
  { id: 'inherit', label: boundaryLabels.inherit },
  { id: 'read-only', label: boundaryLabels['read-only'] },
  { id: 'workspace', label: boundaryLabels.workspace },
  { id: 'sandbox', label: boundaryLabels.sandbox },
  { id: 'unrestricted', label: boundaryLabels.unrestricted },
] as const;
export function validateExecutionPolicy(policy: ExecutionPolicy, caps: ExecutionCapabilities) {
  if (
    caps.unsupported?.some((p) => p.preset === policy.preset && p.boundary === policy.boundary) ||
    !caps.presets.includes(policy.preset) ||
    !caps.boundaries.includes(policy.boundary)
  )
    throw Error('当前 Agent / 接入版本不支持此执行策略或范围；未更改设置。' + caps.detail);
  if (policy.preset === 'inherit' && policy.boundary !== 'inherit')
    throw Error('沿用原生配置时执行范围也须沿用；请先选择明确的执行策略。');
}
export function executionControl(policy: ExecutionPolicy): 'native' | 'manual' | 'risk-based' {
  return policy.preset === 'risk' ? 'risk-based' : policy.preset === 'ask' ? 'manual' : 'native';
}
type RuntimeSession = Pick<Session, 'agent'> & {
  executionPolicy?: ExecutionPolicy;
  workspace?: string;
};
export function executionNativePolicy(session: RuntimeSession): string | undefined {
  return agentDescriptor(session.agent).mapExecutionNativePolicy(session.executionPolicy);
}
export function executionSandbox(session: RuntimeSession) {
  return agentDescriptor(session.agent).mapExecutionSandbox(session.executionPolicy);
}
export function executionReviewer(session: RuntimeSession) {
  return agentDescriptor(session.agent).mapExecutionReviewer(session.executionPolicy);
}
export function executionLabel(policy?: ExecutionPolicy) {
  if (!policy) return '现有审批设置';
  return `${executionPresets.find((p) => p.id === policy.preset)!.label} · ${executionBoundaries.find((b) => b.id === policy.boundary)!.label}`;
}
// Some app-server versions accept auto_review but echo its legacy name.
// Keep the raw receipt for diagnostics and normalize only for comparison.
export function canonicalReviewer(value?: string) {
  return value === 'guardian_subagent' ? 'auto_review' : value;
}
export function verifyAppServerExecution(
  session: RuntimeSession,
  actual: {
    approvalPolicy?: unknown;
    approvalsReviewer?: string;
    sandbox?: { type: string; networkAccess?: boolean; writableRoots?: string[] };
  },
) {
  if (!session.executionPolicy || session.executionPolicy.preset === 'inherit') return;
  const expected = executionNativePolicy(session),
    reviewer = executionReviewer(session),
    sandbox = executionSandbox(session);
  const nativeSandbox = {
    'read-only': 'readOnly',
    'workspace-write': 'workspaceWrite',
    'danger-full-access': 'dangerFullAccess',
  };
  if (
    actual.approvalPolicy !== expected ||
    (reviewer && canonicalReviewer(actual.approvalsReviewer) !== reviewer) ||
    (sandbox && actual.sandbox?.type !== nativeSandbox[sandbox])
  )
    throw new AgentPreflightError(
      '原生未确认所选执行策略 / 沙箱范围；本轮未提交任务。请检查原生版本及组织策略。',
    );
  // Note: app-server `thread/start` and `thread/resume` select sandbox mode
  // (`workspace-write` / `read-only`) without forcing `networkAccess: false`.
  // Some runtimes (e.g. TRAE CLI) report `networkAccess: true` by default in
  // `workspaceWrite`. Do not reject turn submission on `networkAccess`; instead,
  // `hasVerifiedWorkspaceSandbox()` in `approval-risk.ts` strictly gates
  // offline-sandbox command auto-approval on `networkAccess === false`.
  const roots = actual.sandbox?.writableRoots;
  if (sandbox === 'workspace-write' && session.workspace && Array.isArray(roots)) {
    try {
      const workspace = canonicalApprovalPath(session.workspace);
      if (roots.every((root) => root && insideApprovalRoot(canonicalApprovalPath(root), workspace)))
        return;
    } catch {
      // Unknown root identities cannot establish the requested sandbox boundary.
    }
    throw new AgentPreflightError('原生沙箱的可写目录超出工作区或无法核验；本轮未提交任务。');
  }
}

// This is a sanitized execution plan, never a shell command or a credential dump.
export function executionPlan(session: RuntimeSession) {
  const descriptor = agentDescriptor(session.agent);
  return {
    agent: session.agent,
    preset: session.executionPolicy?.preset ?? (descriptor.manualApprovalOnly ? 'ask' : 'inherit'),
    boundary: session.executionPolicy?.boundary ?? 'inherit',
    policy: executionNativePolicy(session),
    reviewer: executionReviewer(session),
    sandbox: executionSandbox(session),
    skipPermissions:
      !!descriptor.skipPermissionsInQuietMode && session.executionPolicy?.preset === 'quiet',
    framework: session.executionPolicy
      ? executionControl(session.executionPolicy)
      : descriptor.manualApprovalOnly
        ? 'manual'
        : undefined,
  };
}
