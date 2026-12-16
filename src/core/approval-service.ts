import { createHash } from 'node:crypto';
import type { Config } from '../config.js';
import type { ApprovalRisk } from './approval-risk.js';
import { approvalBoundary, approvalControlMode } from './approval-control.js';
import { assessApproval, eligibleApproval } from './approval-risk.js';
import type { Interaction, Session, Answer } from './types.js';
import type { Store } from './store.js';
import { approvalOptions } from './approval-decisions.js';

export class ApprovalService {
  constructor(
    private store: Store,
    private rollout?: Config['approvalReuse'],
  ) {}
  // Hold back only the new reusable offers. Ordinary once-only requests and
  // the user's existing risk policy retain their independent semantics.
  reuseEnabled(session: Session, risk: ApprovalRisk) {
    const config = this.rollout;
    if (!config) return true;
    const bucket = createHash('sha256').update(session.id).digest().readUInt32BE(0) % 100;
    return (
      bucket < config.percent &&
      (!config.agents || config.agents.includes(session.agent)) &&
      (!config.categories || config.categories.some((c) => c === risk.category))
    );
  }
  inspect(session: Session, request: Interaction) {
    const risk = assessApproval(session, request.approvalEvidence);
    const boundary = approvalBoundary(session);
    this.store.approvals.request(request.id, session.id, boundary, risk, {
      reuse:
        request.kind === 'approval' &&
        eligibleApproval(risk) &&
        risk.scope &&
        request.approvalRunId &&
        !this.store.approvals.control(session.id).paused &&
        session.agent !== 'pi' &&
        (approvalControlMode(session) !== 'risk-based' || !risk.automatic) &&
        approvalOptions(request).some((o) => o.id === 'allow')
          ? this.reuseEnabled(session, risk)
            ? 'enabled'
            : 'shadow'
          : undefined,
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
  automatic(
    session: Session,
    request: Interaction,
  ): { source: 'rule' | 'grant'; grantId?: string } | undefined {
    const { approvalRisk: risk, approvalRunId: runId, approvalBoundary: boundary } = request;
    if (
      request.kind !== 'approval' ||
      session.id !== request.sessionId ||
      (request.expiresAt !== undefined && Date.now() >= request.expiresAt) ||
      session.agent === 'pi' ||
      !risk ||
      !eligibleApproval(risk) ||
      !boundary ||
      !runId ||
      !request.approvalEvidence ||
      boundary !== approvalBoundary(session) ||
      this.store.approvals.control(session.id).paused ||
      !approvalOptions(request).some((o) => o.id === 'allow') ||
      JSON.stringify(assessApproval(session, request.approvalEvidence)) !== JSON.stringify(risk)
    )
      return;
    if (risk.scope && risk.category && this.reuseEnabled(session, risk)) {
      const grantId = this.store.approvals.match(
        session.id,
        boundary,
        risk.category,
        runId,
        risk.scope.key,
      );
      if (grantId) return { source: 'grant', grantId };
    }
    if (risk.automatic && approvalControlMode(session) === 'risk-based') return { source: 'rule' };
  }
  decide(session: Session, request: Interaction, answer: Answer, source: string, grantId?: string) {
    if (
      request.approvalBoundary &&
      request.approvalBoundary !== approvalBoundary(session) &&
      'allow' in answer &&
      answer.allow
    )
      throw Error('审批边界已变化，请刷新请求；未批准原生操作。');
    if (request.expiresAt !== undefined && Date.now() >= request.expiresAt)
      throw Error('审批已过期');
    if (request.approvalRisk && 'allow' in answer && answer.allow) {
      const current = assessApproval(session, request.approvalEvidence);
      if (JSON.stringify(current) !== JSON.stringify(request.approvalRisk))
        throw Error('操作内容或目标边界已变化，请重新发起审批');
    }
    if (source !== 'human') {
      const confirmed = this.automatic(session, request);
      if (!confirmed || confirmed.source !== source || confirmed.grantId !== grantId)
        throw Error('授权已失效');
      if (grantId) this.store.approvals.used(grantId);
    }
    this.store.approvals.decide(request.id, {
      answer,
      source,
      grantId,
      policyRevision: session.approvalControl?.revision ?? 0,
    });
  }
}
