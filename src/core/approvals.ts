import type { Interaction } from './types.js';
import { approvalOptions } from './approval-decisions.js';

export function approvalGuidance(request: Interaction): string {
  const options = approvalOptions(request);
  const hasSession = options.some((o) => o.id === 'session');
  const scopeNote = hasSession
    ? '允许本次只批准当前操作。本会话内允许按原生授权范围复用，并非所有工具，不跨会话。'
    : '本次未提供会话内授权，不能扩大为“允许所有”。';
  return [
    request.approvalContext
      ? `审批策略：${request.approvalContext.label}（本轮后可用 /tab approval 调整）`
      : '本轮结束后可用 /tab approval 调整本会话审批策略。',
    options.find((o) => o.id === 'class')?.description ?? scopeNote,
  ]
    .filter(Boolean)
    .join('\n');
}

export function approvalSummaryText(request: Interaction): string {
  const summary = request.approvalSummary;
  return [
    request.approvalRisk
      ? `风险：${{ low: '低', medium: '中', high: '高', unknown: '待判断' }[request.approvalRisk.level]} · ${request.approvalRisk.reason}`
      : undefined,
    summary?.operation ?? '原生工具请求；请查看完整请求核对操作内容。',
    ...(summary?.facts.map((f) => `${f.label}：${f.value}`) ?? []),
    summary?.caution,
    approvalGuidance(request),
  ]
    .filter(Boolean)
    .join('\n');
}
