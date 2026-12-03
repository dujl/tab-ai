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
      '已接管请求中，工作区读取、修改及可信项目 pytest 测试自动处理；测试包含插件及本次原生执行/网络权限，不保证沙箱隔离。高风险或信息不足仍确认，不拦截原生自行放行的动作。',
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
  ]);
}
