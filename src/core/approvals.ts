import { riskLabels } from '../web/public/approval-labels.js';
import type { Interaction } from './types.js';
import { approvalOptions, isTurnScope } from './approval-decisions.js';

export function approvalRiskLine(request: Interaction): string {
  const risk = request.approvalRisk;
  if (!risk) return '';
  const indicator = { high: '🔴', medium: '🟠', unknown: '🟠', low: '🔵' }[risk.level];
  return `${indicator} ${riskLabels[risk.level]} · ${risk.reason}`;
}

export function approvalGuidance(request: Interaction): string {
  const scope = approvalOptions(request).find((o) => isTurnScope(o.id) || o.id === 'session');
  return [
    scope
      ? [scope.label, request.approvalRisk?.scope?.label].filter(Boolean).join(' · ')
      : '仅按所选范围生效',
    request.approvalContext && `策略：${request.approvalContext.label}`,
  ]
    .filter(Boolean)
    .join(' · ')
    .replace(/\s+/g, ' ');
}

export function approvalSummaryText(request: Interaction): string {
  const summary = request.approvalSummary;
  return [
    approvalRiskLine(request),
    summary?.operation ?? '原生工具请求，请核对完整参数。',
    ...(summary?.facts.map((f) => `${f.label}：${f.value}`) ?? []),
    summary?.caution,
    approvalGuidance(request),
  ]
    .filter(Boolean)
    .join('\n');
}
