import { approvalBoundary, approvalControlMode } from './approval-control.js';
import { assessApproval } from './approval-risk.js';
import type { Interaction, Session, Answer } from './types.js';
import type { Store } from './store.js';
import { approvalOptions } from './approval-decisions.js';

export class ApprovalService {
  constructor(private store: Store) {}
  inspect(session: Session, request: Interaction) {
    const risk = assessApproval(session, request.approvalEvidence);
    const boundary = approvalBoundary(session);
    this.store.approvals.request(request.id, session.id, boundary, risk, {
      runId: request.approvalRunId,
      agent: session.agent,
      stageId: session.currentStageId,
      nativeId: session.nativeId,
      nativeRequestId: request.approvalEvidence?.nativeRequestId,
      toolId: request.approvalEvidence?.toolId,
      // Keep original secrets out of the additional audit tables.
      kind: request.approvalEvidence?.kind,
      expiresAt: request.expiresAt,
    });
    return { risk, boundary };
  }
  refreshPolicy(session: Session, request: Interaction): boolean {
    if (!request.approvalBoundary) return false;
    const boundary = approvalBoundary(session);
    if (boundary === request.approvalBoundary) return true;
    if (
      JSON.stringify(JSON.parse(boundary).slice(0, 5)) !==
      JSON.stringify(JSON.parse(request.approvalBoundary).slice(0, 5))
    )
      return false;
    const current = assessApproval(session, request.approvalEvidence);
    if (
      current.fingerprint !== request.approvalRisk?.fingerprint ||
      current.level !== request.approvalRisk.level ||
      current.rule !== request.approvalRisk.rule
    )
      return false;
    request.approvalBoundary = boundary;
    this.store.approvals.reevaluate(request.id, boundary, current);
    return true;
  }
  automatic(
    session: Session,
    request: Interaction,
  ): { source: 'rule' | 'grant' | 'native-grant'; grantId?: string } | undefined {
    if (session.agent === 'pi') return;
    if (!this.refreshPolicy(session, request)) return;
    if (
      approvalControlMode(session) === 'native' &&
      request.approvalEvidence?.nativeGrantMatched &&
      request.approvalBoundary === approvalBoundary(session) &&
      approvalOptions(request).some((o) => o.id === 'allow')
    )
      return { source: 'native-grant' };
    if (
      !request.approvalRisk?.automatic ||
      !request.approvalRisk.category ||
      !request.approvalEvidence ||
      !approvalOptions(request).some((o) => o.id === 'allow')
    )
      return;
    // Never trust a result computed against a previous stage or policy revision.
    if (request.approvalBoundary !== approvalBoundary(session)) return;
    const risk = assessApproval(session, request.approvalEvidence);
    if (
      !risk.automatic ||
      risk.fingerprint !== request.approvalRisk.fingerprint ||
      risk.level !== request.approvalRisk.level ||
      risk.rule !== request.approvalRisk.rule ||
      risk.category !== request.approvalRisk.category ||
      JSON.stringify(risk.profile) !== JSON.stringify(request.approvalRisk.profile)
    )
      return;
    const grantId = this.store.approvals.match(
      session.id,
      request.approvalBoundary,
      risk.category!,
    );
    if (grantId) return { source: 'grant', grantId };
    if (approvalControlMode(session) === 'risk-based') return { source: 'rule' };
  }
  decide(session: Session, request: Interaction, answer: Answer, source: string, grantId?: string) {
    if (request.approvalBoundary && !this.refreshPolicy(session, request))
      throw Error('审批边界已变化，请刷新请求；未批准原生操作。');
    if (request.expiresAt !== undefined && Date.now() >= request.expiresAt)
      throw Error('审批已过期');
    if (request.approvalRisk && 'allow' in answer && answer.allow) {
      const current = assessApproval(session, request.approvalEvidence);
      if (
        current.fingerprint !== request.approvalRisk.fingerprint ||
        current.level !== request.approvalRisk.level ||
        current.rule !== request.approvalRisk.rule ||
        current.category !== request.approvalRisk.category ||
        JSON.stringify(current.profile) !== JSON.stringify(request.approvalRisk.profile)
      )
        throw Error('操作内容或目标边界已变化，请重新发起审批');
    }
    this.store.approvals.decide(request.id, {
      answer,
      source,
      grantId,
      policyRevision: session.approvalControl?.revision ?? 0,
    });
  }
}
