import { z } from 'zod';
import type { Session } from './types.js';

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
export const DEFAULT_TRAE_EXECUTION_POLICY = {
  version: 1,
  preset: 'risk',
  boundary: 'workspace',
} as const satisfies ExecutionPolicy;
export const DEFAULT_CODEX_EXECUTION_POLICY = {
  version: 1,
  preset: 'risk',
  boundary: 'inherit',
} as const satisfies ExecutionPolicy;

// The user can opt out of prompts for this session, never for its successor.
export function successorExecutionPolicy(policy?: ExecutionPolicy): ExecutionPolicy | undefined {
  return policy?.preset === 'quiet' ? { ...policy, preset: 'ask' } : policy;
}
export interface ExecutionCapabilities {
  presets: ExecutionPolicy['preset'][];
  boundaries: ExecutionPolicy['boundary'][];
  unsupported?: Pick<ExecutionPolicy, 'preset' | 'boundary'>[];
  source: string;
  detail: string;
}
export const executionPresets = [
  {
    id: 'inherit',
    label: '沿用原生配置',
    description: '不覆盖原生审批与执行范围，实际行为由原生配置决定。',
  },
  {
    id: 'ask',
    label: '按需人工确认',
    description: '由原生判断何时申请权限；送达的请求由用户确认，并非每个工具必问。',
  },
  {
    id: 'risk',
    label: '框架风险分级自动',
    description:
      '仅对接管的原生请求分级：核验普通文件操作、固定单文件读取命令和目录查询，其他命令、额外权限和信息不足需确认。原生自行放行的动作不保证被拦截。',
  },
  {
    id: 'native-auto',
    label: '原生自动审查',
    description: '交由原生自动模式审查，可能批准或拒绝，不保证高风险转人工。',
  },
  {
    id: 'quiet',
    label: '免审批执行',
    description:
      '沙箱范围内的删除和脚本等高风险操作也可能直接执行。执行范围另行选择。原生禁止规则、组织限制及交互式提问仍可能生效。',
  },
] as const;
export const executionBoundaries = [
  { id: 'inherit', label: '沿用原生执行范围' },
  { id: 'read-only', label: '原生只读沙箱' },
  { id: 'workspace', label: '原生工作区写入沙箱' },
  { id: 'sandbox', label: '启用原生终端沙箱' },
  { id: 'unrestricted', label: '关闭原生沙箱 · 完全访问' },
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
type RuntimeSession = Pick<Session, 'agent'> & { executionPolicy?: ExecutionPolicy };
export function executionNativePolicy(session: RuntimeSession): string | undefined {
  if (session.agent === 'pi') return 'on-request';
  const preset = session.executionPolicy?.preset;
  if (!preset || preset === 'inherit') return undefined;
  if (session.agent === 'codex' || session.agent === 'traecli')
    return preset === 'quiet' ? 'never' : 'on-request';
  if (session.agent === 'claude')
    return preset === 'quiet' ? 'bypassPermissions' : preset === 'native-auto' ? 'auto' : 'default';
  if (session.agent === 'agy') return preset === 'native-auto' ? 'auto' : 'default';
  return undefined;
}
export function executionSandbox(session: RuntimeSession) {
  if (!['codex', 'traecli'].includes(session.agent)) return undefined;
  const boundary = session.executionPolicy?.boundary;
  return boundary === 'read-only'
    ? 'read-only'
    : boundary === 'workspace'
      ? 'workspace-write'
      : boundary === 'unrestricted'
        ? 'danger-full-access'
        : undefined;
}
export function executionReviewer(session: RuntimeSession) {
  if (
    !['codex', 'traecli'].includes(session.agent) ||
    !session.executionPolicy ||
    session.executionPolicy.preset === 'inherit'
  )
    return undefined;
  return session.executionPolicy.preset === 'native-auto' ? 'auto_review' : 'user';
}
export function executionLabel(policy?: ExecutionPolicy) {
  if (!policy) return '现有审批设置';
  return `${executionPresets.find((p) => p.id === policy.preset)!.label} · ${executionBoundaries.find((b) => b.id === policy.boundary)!.label}`;
}
export function verifyAppServerExecution(
  session: RuntimeSession,
  actual: { approvalPolicy?: unknown; approvalsReviewer?: string; sandbox?: { type: string } },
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
    (reviewer && actual.approvalsReviewer !== reviewer) ||
    (sandbox && actual.sandbox?.type !== nativeSandbox[sandbox])
  )
    throw Error('原生未确认所选执行策略 / 沙箱范围；本轮未提交任务。请检查原生版本及组织策略。');
}

// This is a sanitized execution plan, never a shell command or a credential dump.
export function executionPlan(session: RuntimeSession) {
  return {
    agent: session.agent,
    preset: session.agent === 'pi' ? 'ask' : (session.executionPolicy?.preset ?? 'inherit'),
    boundary: session.executionPolicy?.boundary ?? 'inherit',
    policy: executionNativePolicy(session),
    reviewer: executionReviewer(session),
    sandbox: executionSandbox(session),
    skipPermissions:
      ['claude', 'agy'].includes(session.agent) && session.executionPolicy?.preset === 'quiet',
    framework:
      session.agent === 'pi'
        ? 'manual'
        : session.executionPolicy
          ? executionControl(session.executionPolicy)
          : undefined,
  };
}
