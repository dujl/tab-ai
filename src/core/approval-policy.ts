import { agentDescriptor } from '../agents/registry.js';
import { executionNativePolicy, executionReviewer } from './execution-policy.js';
import { controlledNativePolicy } from './approval-control.js';
import type { AgentKind, Interaction, Session } from './types.js';
import { approvalOptions } from './approval-decisions.js';

export function supportsAutoApproval(
  agent: AgentKind,
  request: Pick<
    Interaction,
    'kind' | 'approvalAutomation' | 'approvalOptions' | 'approvalEvidence'
  >,
) {
  if (
    request.kind === 'approval' &&
    request.approvalEvidence?.agent === agent &&
    request.approvalEvidence.nativeRequestId &&
    approvalOptions(request).some((o) => o.id === 'allow')
  )
    return true;
  const tag = agentDescriptor(agent).approvalAutomationTag;
  return (
    tag !== undefined &&
    request.kind === 'approval' &&
    request.approvalAutomation === tag &&
    approvalOptions(request).some((o) => o.id === 'allow')
  );
}

// An explicit `native` opts out of the framework default for this session.
export function selectedApprovalPolicy(
  session: Pick<Session, 'agent' | 'approvalPolicy' | 'approvalControl' | 'executionPolicy'>,
): string {
  const descriptor = agentDescriptor(session.agent);
  if (descriptor.manualApprovalOnly) return descriptor.manualApprovalPolicy;
  if (session.executionPolicy) return executionNativePolicy(session) ?? 'native';
  return (
    session.approvalPolicy ??
    (descriptor.usesAppServer ? descriptor.manualApprovalPolicy : 'native')
  );
}
export function nativeApprovalPolicy(
  session: Pick<Session, 'agent' | 'approvalPolicy' | 'approvalControl' | 'executionPolicy'>,
): string | undefined {
  if (session.executionPolicy) return executionNativePolicy(session);
  const forced = controlledNativePolicy(session);
  if (forced) return forced;
  const mode = selectedApprovalPolicy(session);
  const overrides = agentDescriptor(session.agent).legacyApprovalOverrides;
  if (overrides && Object.hasOwn(overrides, mode)) return overrides[mode];
  return mode === 'native' ? undefined : mode;
}
export function manualApprovalPolicy(agent: AgentKind): string {
  return agentDescriptor(agent).manualApprovalPolicy;
}
export function nativeApprovalReviewer(
  session: Pick<Session, 'agent' | 'approvalPolicy' | 'approvalControl' | 'executionPolicy'>,
) {
  if (session.executionPolicy) return executionReviewer(session);
  if (!agentDescriptor(session.agent).usesAppServer) return undefined;
  if (session.approvalControl && session.approvalControl.mode !== 'native') return 'user' as const;
  if (selectedApprovalPolicy(session) === 'native') return undefined;
  return session.approvalPolicy === 'on-request-auto-review'
    ? ('auto_review' as const)
    : ('user' as const);
}
export function approvalModes(
  agent: AgentKind,
): { id: string; label: string; description: string }[] {
  return agentDescriptor(agent).approvalModes();
}

// A request snapshot, not a promise that inherited native settings are known.
export function approvalPolicyContext(
  agent: AgentKind,
  policy: unknown,
  reported = false,
): { label: string; description: string } {
  if (policy === 'auto-allow')
    return {
      label: '旧版全部自动允许（已暂停）',
      description:
        '未按旧策略自动放行；请在本会话选择常规操作自动批准、每次申请都问我或使用 Agent 默认设置。',
    };
  const mode = approvalModes(agent).find((m) => m.id === (policy ?? 'native'));
  if (mode)
    return {
      label: mode.label,
      description:
        (mode.id === 'auto-allow'
          ? '本会话框架策略。'
          : reported
            ? '原生当前生效策略。'
            : '本会话设置。') + mode.description,
    };
  if (
    agentDescriptor(agent).usesAppServer &&
    policy &&
    typeof policy === 'object' &&
    'granular' in policy
  ) {
    const granular = (policy as { granular: unknown }).granular;
    if (granular && typeof granular === 'object') {
      const names: Record<string, string> = {
        sandbox_approval: '沙箱权限',
        rules: '规则触发',
        mcp_elicitations: 'MCP 确认',
        request_permissions: '权限申请',
        skill_approval: '技能审批',
      };
      const categories = Object.entries(names)
        .filter(([key]) => typeof (granular as Record<string, unknown>)[key] === 'boolean')
        .map(
          ([key, label]) =>
            `${label}：${(granular as Record<string, unknown>)[key] ? '可询问' : '不询问并拒绝'}`,
        );
      return {
        label: '原生分类审批',
        description: categories.length
          ? categories.join('；')
          : '原生返回分类策略；具体范围由原生权限规则决定。',
      };
    }
  }
  return {
    label: '原生自定义策略',
    description: '由原生 Agent 的权限规则处理，框架未将此策略映射为可编辑模式。',
  };
}
