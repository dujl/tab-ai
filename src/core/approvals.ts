import type { Interaction } from './types.js';
import { approvalOptions } from './approval-decisions.js';

export function approvalGuidance(request: Interaction): string {
  const options = approvalOptions(request);
  const hasSession = options.some((o) => o.id === 'session');
  const hasAuto = options.some((o) => o.id === 'auto');
  const scopeNote = hasSession
    ? `仅本次只批准当前操作；本会话内允许仅复用相同授权范围，不是允许所有工具、不跨会话${hasAuto ? '；风险分级自动只覆盖能够可靠判断的请求，高风险和未知仍需确认' : ''}。`
    : `本次未提供会话内授权，不能扩大为“允许所有”${hasAuto ? '；风险分级自动只覆盖能够可靠判断的请求，高风险和未知仍需确认' : ''}。`;
  return [
    request.approvalContext
      ? `审批策略：${request.approvalContext.label}（本轮后可用 /tab approval 调整）`
      : '本轮结束后可用 /tab approval 调整本会话审批策略。',
    scopeNote,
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
