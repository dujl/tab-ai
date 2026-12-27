import { agentDescriptor } from '../agents/registry.js';
import type { Session } from './types.js';
import { channelInstructions } from './channel-instructions.js';

export function sessionIdentity(session: Session): string {
  const agent = agentDescriptor(session.agent);
  const lines = [
    `${agent.displayName} 原生 ID：${session.nativeId ?? '尚未启动，首次启动后自动显示'}`,
    `tab-ai 管理 ID：${session.id}`,
  ];
  lines.push(
    `附加指令：${session.instructions ? `已设置（${session.instructions.length} 字符），首次任务开始后固定；/tab instructions 查看` : '未设置，沿用原生指令'}`,
  );
  if (channelInstructions(session))
    lines.push('通道背景：自动附加当前聊天平台背景；/tab instructions 查看。');
  lines.push(...agent.resumeIdentityLines(session));
  return lines.join('\n');
}
