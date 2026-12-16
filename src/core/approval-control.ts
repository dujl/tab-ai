import { executionControl, executionNativePolicy } from './execution-policy.js';
import type { AgentKind, Session } from './types.js';
import { realpathSync } from 'node:fs';

export type ApprovalMode = 'risk-based' | 'manual' | 'native';
export interface ApprovalControl {
  mode: ApprovalMode;
  revision: number;
}
export interface NativeApprovalState {
  agent: AgentKind;
  nativeId?: string;
  stageId?: string;
  policy?: string;
  reviewer?: string;
  sandbox?: string;
  networkAccess?: boolean;
  writableRootCount?: number;
  sandboxDigest?: string;
  reused?: boolean;
  modes?: string[];
  verification?: 'native-reported' | 'launch-configured';
  executionRevision?: number;
  executionPolicy?: import('./execution-policy.js').ExecutionPolicy;
  at: number;
}
export const approvalControlModes = [
  {
    id: 'risk-based',
    label: '风险分级自动',
    description:
      '核验普通文件读写、固定单文件读取命令和目录查询，其他命令、额外权限及证据不足的请求需确认。仅处理原生上送的操作。',
  },
  {
    id: 'manual',
    label: '人工确认',
    description: '送到框架的工具权限申请由用户确认；已获原生许可的动作不一定再次询问。',
  },
  {
    id: 'native',
    label: '原生策略',
    description: '默认直接沿用原生配置；仅需要修改时选择本会话指定，不改全局或项目配置。',
  },
] as const;
export function approvalControlMode(
  session: Pick<Session, 'approvalControl' | 'approvalPolicy' | 'executionPolicy'> & {
    agent?: AgentKind;
  },
): ApprovalMode {
  if (session.agent === 'pi') return 'manual';
  if (session.executionPolicy) return executionControl(session.executionPolicy);
  return (
    session.approvalControl?.mode ??
    (session.approvalPolicy === 'auto-allow' ||
    (session.approvalPolicy === undefined &&
      (session.agent === 'codex' || session.agent === 'traecli'))
      ? 'manual'
      : 'native')
  );
}
export function controlledNativePolicy(
  session: Pick<Session, 'agent' | 'approvalControl' | 'approvalPolicy' | 'executionPolicy'>,
): string | undefined {
  if (session.executionPolicy) return executionNativePolicy(session);
  if (!session.approvalControl || session.approvalControl.mode === 'native') return undefined;
  return session.agent === 'codex' || session.agent === 'traecli'
    ? 'on-request'
    : session.agent === 'claude' || session.agent === 'agy'
      ? 'default'
      : undefined;
}
export function approvalBoundary(session: Session): string {
  let realWorkspace: string | undefined;
  try {
    realWorkspace = realpathSync(session.workspace);
  } catch {}
  return JSON.stringify([
    session.id,
    session.currentStageId ?? '',
    session.agent,
    session.nativeId ?? '',
    { configured: session.workspace, real: realWorkspace },
    session.approvalControl?.revision ?? 0,
    session.executionPolicy,
    session.nativeApprovalState?.sandbox,
    session.nativeApprovalState?.sandboxDigest,
    session.nativeApprovalState?.reviewer,
    session.nativeApprovalState?.policy,
    session.nativeApprovalState?.networkAccess,
    session.nativeApprovalState?.writableRootCount,
  ]);
}
