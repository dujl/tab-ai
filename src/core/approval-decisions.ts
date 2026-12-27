import type { Answer, Interaction } from './types.js';
export type ApprovalAction =
  'allow' | 'session' | 'auto' | 'class' | 'directory' | 'deny' | 'cancel';
export function isTurnScope(value: string | undefined): value is 'class' | 'directory' {
  return value === 'class' || value === 'directory';
}
export const approvalChoices = (
  session = false,
  cancel = false,
): NonNullable<Interaction['approvalOptions']> => [
  { id: 'allow', label: '允许本次', description: '只批准当前请求；后续请求仍由原生权限规则判断。' },
  ...(session
    ? [
        {
          id: 'session' as const,
          label: '本会话允许此类',
          description:
            '本会话内仅按当前原生请求的授权范围复用，不是允许所有工具，不共享给其他会话；关闭、重启或原生实例回收后失效。',
        },
      ]
    : []),
  { id: 'deny', label: '拒绝', description: '不批准当前操作。' },
  ...(cancel
    ? [
        {
          id: 'cancel' as const,
          label: '取消当前请求',
          description: '取消本次原生请求，不授予权限。',
        },
      ]
    : []),
];
export function approvalOptions(request: Pick<Interaction, 'approvalOptions'>) {
  return request.approvalOptions ?? approvalChoices();
}
// Older requests can include both negative actions or put a grant after deny.
export function primaryApprovalOptions(
  request: Pick<Interaction, 'approvalOptions' | 'elicitation'>,
) {
  const options = approvalOptions(request);
  if (request.elicitation) return options;
  const allow = options.find((o) => o.id === 'allow');
  const scope = options.find((o) => isTurnScope(o.id)) ?? options.find((o) => o.id === 'session');
  const negative = options.find((o) => o.id === 'deny') ?? options.find((o) => o.id === 'cancel');
  return [allow, scope, negative].filter((o) => o !== undefined);
}
export function approvalAnswer(action: ApprovalAction): Answer {
  return action === 'allow'
    ? { allow: true }
    : action === 'auto'
      ? { allow: true, scope: 'auto' }
      : isTurnScope(action)
        ? { allow: true, scope: action }
        : action === 'session'
          ? { allow: true, scope: 'session' }
          : action === 'cancel'
            ? { allow: false, cancel: true }
            : { allow: false };
}
export function approvalAction(answer: Answer): ApprovalAction {
  if (!('allow' in answer)) throw Error('此请求需要审批决定');
  return answer.allow
    ? answer.scope === 'auto'
      ? 'auto'
      : isTurnScope(answer.scope)
        ? answer.scope
        : answer.scope === 'session'
          ? 'session'
          : 'allow'
    : answer.cancel
      ? 'cancel'
      : 'deny';
}
export function approvalDecisionText(answer: Answer) {
  const action = approvalAction(answer);
  return {
    allow: '已允许本次操作',
    auto: '已允许本次，并开启常规操作自动批准',
    class: '已允许本次及本轮后续同范围操作',
    directory: '已允许本次及本轮后续同目录同类文件操作',
    session: '已允许本会话内所选授权范围',
    deny: '已拒绝本次操作',
    cancel: '已取消当前请求，未批准',
  }[action];
}
