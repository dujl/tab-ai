import { presetLabels } from '../../web/public/approval-labels.js';
import { eligibleApproval, eligibleTurnGrant } from '../approval-risk.js';
import type { ApprovalService } from '../approval-service.js';
import { approvalBoundary, approvalControlMode } from '../approval-control.js';
import {
  approvalPolicyContext,
  selectedApprovalPolicy,
  supportsAutoApproval,
} from '../approval-policy.js';
import {
  approvalDecisionText,
  approvalOptions,
  primaryApprovalOptions,
  isTurnScope,
} from '../approval-decisions.js';
import type { Tasks } from '../tasks.js';
import type { TaskContinuity } from '../continuity.js';
import type { TaskQuestions } from '../task-questions.js';
import { virtualSessions } from '../virtual-sessions.js';
import { randomUUID } from 'node:crypto';
import { type Config } from '../../config.js';
import type { Store } from '../store.js';
import {
  type AgentAdapter,
  type AgentKind,
  type Answer,
  type Channel,
  type Incoming,
  type Interaction,
  type InteractionDelivery,
  type Session,
  errorMessage,
} from '../types.js';
import {
  interactionText,
  validateAnswer,
  InteractionTimeoutError,
  interactionTimeoutText,
} from '../interactions.js';

import type { ExecutionPolicyController } from './execution-policy-controller.js';
import type { ManagerEventBus } from './event-bus.js';
import { channelCapabilities } from '../../channels/capabilities.js';

type Pending = {
  request: Interaction;
  settle: (answer: Answer, alreadyClosed?: boolean) => void;
  cancel: () => void;
};

interface InteractionContext {
  config: Pick<Config, 'interactionTimeoutMs' | 'approvalBatchMs'>;
  agents: Record<AgentKind, AgentAdapter>;
  tasks: Pick<Tasks, 'forSession' | 'enqueueUser' | 'isAncestor'>;
  questions: Pick<TaskQuestions, 'has' | 'clear' | 'remember' | 'offer'>;
  channels: ReadonlyMap<string, Channel>;
  continuity: Pick<TaskContinuity, 'notice'>;
  policies: Pick<
    ExecutionPolicyController,
    'releasePending' | 'approvalPolicyInfo' | 'showExecutionPolicy'
  >;
  events: Pick<ManagerEventBus, 'emit'>;
  active(id: string): { controller: AbortController; promise: Promise<void> } | undefined;
  signal: AbortSignal;
  closing(): boolean;
  authorized(message: Incoming): boolean;
  start(session: Session, message: Incoming): void;
  save(session: Session): void;
  refresh(id: string): void;
  send(
    message: Incoming,
    text: string,
    id: string,
    notice?: { id: string; count: number },
  ): Promise<void>;
}

export class InteractionCoordinator {
  constructor(
    private readonly store: Store,
    private readonly approvals: ApprovalService,
    private readonly context: InteractionContext,
  ) {}
  readonly pending = new Map<string, Pending>();
  private approvalBatches = new Map<
    string,
    Array<{ request: Interaction; finish: (grouped: boolean) => void }>
  >();
  private interactionJobs = new Set<Promise<void>>();

  async drain(): Promise<void> {
    while (this.interactionJobs.size) await Promise.all([...this.interactionJobs]);
  }
  hasPending(id: string): boolean {
    return [...this.pending.values()].some(({ request }) => request.sessionId === id);
  }
  interactions(): Interaction[] {
    return [...this.pending.values()]
      .filter(({ request }) => !this.context.questions.has(request.id))
      .map(({ request }) => {
        const view: Interaction = { ...request, approvalEvidence: undefined };
        if (
          view.futureTurnChoice &&
          (this.store.get(view.sessionId)?.pendingExecutionPolicy ||
            view.futureTurnChoice.epoch !== this.store.approvals.control(view.sessionId).epoch)
        )
          delete view.futureTurnChoice;
        if (
          view.approvalOffer &&
          view.approvalOffer.epoch !== this.store.approvals.control(view.sessionId).epoch
        ) {
          delete view.approvalOffer;
          view.approvalOptions = view.approvalOptions?.filter(
            (o) => o.id !== 'session' && !isTurnScope(o.id),
          );
        }
        return view;
      });
  }
  trackInteraction(job: Promise<void>): void {
    const settled = job
      .catch(() => {
        console.error('Interaction delivery failed');
      })
      .finally(() => this.interactionJobs.delete(settled));
    this.interactionJobs.add(settled);
  }
  cancelAsyncQuestions(id: string): void {
    for (const pending of this.pending.values())
      if (pending.request.sessionId === id && pending.request.mode === 'async') pending.cancel();
  }
  answerAsyncText(session: Session, text: string): boolean {
    const pending = this.interactions().filter(
      (r) => r.sessionId === session.id && r.mode === 'async',
    );
    if (pending.length !== 1 || pending[0]!.questions?.length !== 1) return false;
    const request = pending[0]!,
      question = request.questions![0]!,
      value = text.trim();
    const index = /^(?:选|选择)?\s*([1-9]\d*)[。.!！]?$/.exec(value);
    const answer =
      question.options?.find((o) => o === value) ??
      (index ? question.options?.[Number(index[1]) - 1] : undefined);
    if (!answer) return false;
    this.answer(session.id, request.id, { answers: { [question.id]: [answer] } });
    return true;
  }
  sessionOrigin(session: Session, message: Incoming): Incoming {
    return {
      ...message,
      route: session.route,
      ...(session.route.platform === 'lark'
        ? { replyTo: session.route.thread.startsWith('om_') ? session.route.thread : undefined }
        : {}),
      sessionAnchor: virtualSessions(session.route),
    };
  }
  askAsync(
    session: Session,
    message: Incoming,
    request: Omit<Interaction, 'id' | 'sessionId' | 'createdAt'>,
    delivery: Promise<void>,
  ): void {
    if (request.kind !== 'question') throw new Error('异步交互只支持提问。');
    message = this.sessionOrigin(session, message);
    const origin = this.context.active(session.id),
      nativeId = session.nativeId,
      workspace = session.workspace,
      revision = session.settingsRevision;
    const response = this.ask(
      session,
      message,
      { ...request, mode: 'async' },
      this.context.signal,
      delivery,
    );
    this.trackInteraction(
      (async () => {
        let answer: Answer;
        try {
          answer = await response;
        } catch {
          return;
        } // Expiry/cancellation does not stop background analysis.
        try {
          if (!('answers' in answer)) throw new Error('回答格式无效');
          const text = (request.questions ?? [])
            .map((q) => `${q.question}\n用户回答：${(answer.answers[q.id] ?? []).join('、')}`)
            .join('\n\n');
          const valid = () => {
            const latest = this.store.get(session.id);
            if (
              this.context.closing() ||
              !latest ||
              latest.nativeId !== nativeId ||
              latest.workspace !== workspace ||
              latest.settingsRevision !== revision ||
              ['closed', 'detached', 'interrupted', 'error'].includes(latest.status) ||
              !this.context.authorized(message)
            )
              throw new Error('原会话状态已变化');
            const active = this.context.active(session.id);
            if (active && active !== origin) throw new Error('原会话已有新的任务');
            if (
              origin?.controller.signal.aborted &&
              errorMessage(origin.controller.signal.reason) !== '本轮已结束'
            )
              throw new Error('原任务已停止');
            return latest;
          };
          let latest = valid();
          if (origin && this.context.active(session.id) === origin) {
            if (
              await this.context.agents[session.agent].steer!(latest, text, this.context.signal)
            ) {
              this.store.event(session.id, 'user', text);
              this.store.event(
                session.id,
                'async_answer_delivered',
                '已向原生会话当前轮提交回答。',
              );
              return;
            }
            await origin.promise;
            latest = valid();
          }
          // Only a confirmed idle turn may start a continuation, in the same native thread.
          if (latest.taskId) this.context.tasks.enqueueUser(latest.id, text, randomUUID());
          else
            this.context.start(latest, {
              ...message,
              id: randomUUID(),
              text,
              attachments: undefined,
            });
        } catch {
          this.store.event(
            session.id,
            'delivery_error',
            '异步回答未确认送达原生会话；未自动重试。',
          );
          await this.context.send(
            message,
            '这次回答未确认送达原会话，未自动重试。请查看会话状态，再重新说明你的选择。',
            session.id,
          );
        }
      })(),
    );
  }

  // Return true only when an automatic decision has already been recorded.
  private prepareApproval(session: Session, interaction: Interaction, canAuto: boolean): boolean {
    const assessed = this.approvals.inspect(session, interaction);
    interaction.approvalRisk = assessed.risk;
    const control = this.store.approvals.control(session.id);
    const mode = approvalControlMode(session);
    if (mode === 'risk-based' || control.paused)
      interaction.approvalContext = {
        label: control.paused ? '自动批准已暂停' : presetLabels.risk,
        description: '仅处理原生上送的审批。更改策略不会批准已有请求。',
      };
    else if (interaction.approvalContext && (session.executionPolicy || mode === 'manual')) {
      const preset = session.executionPolicy?.preset ?? 'ask';
      interaction.approvalContext = {
        ...interaction.approvalContext,
        label: presetLabels[preset],
      };
    }
    interaction.approvalBoundary = assessed.boundary;
    const risk = assessed.risk;
    const canReuse =
      canAuto &&
      !!interaction.approvalRunId &&
      !control.paused &&
      !!risk.scope &&
      eligibleTurnGrant(risk) &&
      this.approvals.reuseEnabled(session, risk);
    const canSession =
      !control.paused &&
      !this.context.policies.releasePending(session.id) &&
      risk.level !== 'high' &&
      ((canReuse && eligibleApproval(risk)) ||
        interaction.approvalEvidence?.nativeScopedRule === true);
    delete interaction.approvalOffer;
    interaction.approvalOptions = approvalOptions(interaction).filter(
      (o) => !isTurnScope(o.id) && o.id !== 'auto' && (o.id !== 'session' || canSession),
    );
    if (canReuse && risk.scope && (mode !== 'risk-based' || !risk.automatic)) {
      interaction.approvalOffer = { id: randomUUID(), epoch: control.epoch };
      const directory = risk.scope.directory;
      interaction.approvalOptions.push({
        id: directory ? 'directory' : 'class',
        label: directory
          ? risk.category === 'directory-read'
            ? '本轮允许读取此目录'
            : '本轮允许编辑此目录'
          : '本轮允许此类',
        description:
          '允许本次、匹配的待审批请求及后续请求' +
          (directory ? '，仅限' : '。') +
          risk.scope.label +
          (directory ? '。不含子目录、隐藏文件、受保护文件、删除及命令。' : '。') +
          '本轮结束或 4 小时后失效，可随时撤销。',
      });
      if (canSession && !directory) {
        const description =
          '框架将自动批准匹配的待审批和后续请求。' +
          risk.scope.label +
          '。本会话内最多 24 小时，可随时撤销框架授权。';
        const native = interaction.approvalOptions.find((o) => o.id === 'session');
        // Keep the shorter grant on the card. Offer session reuse explicitly
        // in the Web confirmation dialog and in /tab pending.
        interaction.approvalOffer.sessionOption = {
          id: 'session',
          label: native?.label ?? '本会话允许此类',
          description: [native?.description, description].filter(Boolean).join(' '),
        };
        interaction.approvalOptions = interaction.approvalOptions.filter((o) => o.id !== 'session');
      }
    }
    if (interaction.approvalOptions.some((o) => o.id === 'session'))
      interaction.approvalOffer ??= { id: randomUUID(), epoch: control.epoch };
    interaction.approvalOptions = primaryApprovalOptions(interaction);
    const automatic = this.approvals.automatic(session, interaction);
    if (automatic) {
      this.decideAutomatic(session, interaction, automatic);
      return true;
    }
    interaction.approvalRuleCount = this.store.approvals
      .promptCounts(session.id)
      .find((item) => item.rule === risk.rule)?.count;
    if (interaction.approvalRunId && !control.paused) {
      const grants = this.store.approvals.list(session.id, assessed.boundary);
      if (grants.length) {
        const reason =
          interaction.approvalEvidence?.extraPermissions ||
          interaction.approvalEvidence?.kind === 'network'
            ? '本次还申请额外权限，已有授权不包含这些权限。'
            : risk.scope && grants.some((g) => g.category === risk.category)
              ? '目标目录或操作范围与已有授权不同。'
              : '已有授权未覆盖本次操作。';
        const summary = interaction.approvalSummary ?? {
          operation: interaction.title,
          facts: [],
        };
        interaction.approvalSummary = {
          ...summary,
          caution: [reason, summary.caution].filter(Boolean).join(' '),
        };
      }
    }

    this.offerFutureTurnChoice(session, interaction, control, mode);
    this.store.approvals.state(interaction.id, 'awaiting_human');
    return false;
  }

  private offerFutureTurnChoice(
    session: Session,
    interaction: Interaction,
    control: { paused: boolean; epoch: number },
    mode: ReturnType<typeof approvalControlMode>,
  ) {
    delete interaction.futureTurnChoice;
    if (
      !control.paused &&
      !session.pendingExecutionPolicy &&
      ['codex', 'traecli'].includes(session.agent) &&
      mode !== 'native' &&
      interaction.approvalRunId &&
      !interaction.elicitation
    ) {
      const receipt = this.context.policies.approvalPolicyInfo(session.id).nativeState;
      const boundary =
        receipt?.sandbox === 'readOnly'
          ? 'read-only'
          : receipt?.sandbox === 'workspaceWrite'
            ? 'workspace'
            : undefined;
      if (
        boundary &&
        receipt?.policy === 'on-request' &&
        receipt.reviewer === 'user' &&
        this.store.approvals.firstPolicyPrompt(session.id, interaction.id)
      ) {
        interaction.futureTurnChoice = { boundary, epoch: control.epoch };
        interaction.approvalContext = {
          label: interaction.approvalContext?.label ?? presetLabels.ask,
          description:
            (interaction.approvalContext?.description ?? '') +
            ' 可单独设置本会话后续轮次的审批策略，聊天中使用 /tab approval execution-menu。',
        };
      }
    }
  }

  ask(
    session: Session,
    message: Incoming,
    request: Omit<Interaction, 'id' | 'sessionId' | 'createdAt'>,
    signal: AbortSignal,
    beforeDelivery?: Promise<void>,
  ): Promise<Answer> {
    signal.throwIfAborted();
    if (
      request.kind === 'question' &&
      (!request.questions?.length ||
        new Set(request.questions.map((q) => q.id)).size !== request.questions.length)
    )
      throw new Error('Agent 返回了空问题或重复的问题 ID，请使用原生终端。');
    const task = this.context.tasks.forSession(session.id);
    const interactionMessage = this.sessionOrigin(session, message);
    const canAuto = supportsAutoApproval(session.agent, request);
    const currentApprovalSession = this.store.get(session.id) ?? session;
    const now = Date.now();
    const interaction: Interaction = {
      ...request,
      ...(request.kind === 'approval' && !request.approvalContext
        ? { approvalContext: approvalPolicyContext(session.agent, selectedApprovalPolicy(session)) }
        : {}),
      ...(task?.parentId ? { title: `${task.title} · ${request.title}` } : {}),
      id: randomUUID(),
      sessionId: session.id,
      createdAt: now,
      expiresAt: Math.min(
        now + this.context.config.interactionTimeoutMs,
        request.expiresAt ?? Infinity,
      ),
    };
    if (
      request.kind === 'approval' &&
      this.prepareApproval(currentApprovalSession, interaction, canAuto)
    )
      return Promise.resolve({ allow: true });
    if (request.mode !== 'async') {
      session.status = 'waiting';
      this.context.save(session);
    }
    this.store.event(
      session.id,
      'interaction',
      JSON.stringify({ ...interaction, approvalEvidence: undefined }),
    );
    this.context.refresh(session.id);
    return new Promise((resolve, reject) => {
      let delivery: InteractionDelivery | undefined, finished: string | undefined;
      const closeCard = () => {
        if (delivery && finished)
          this.trackInteraction(
            (async () => {
              try {
                await delivery!.close(finished!);
                this.store.event(
                  session.id,
                  'interaction_card_synced',
                  JSON.stringify({ id: interaction.id, status: finished }),
                );
              } catch (error) {
                // Only a sanitized diagnostic produced by the Lark updater may be recorded.
                const detail =
                  error instanceof Error &&
                  /^卡片状态同步失败（(?:飞书错误码 -?\d+|HTTP \d+|网络 [A-Z_]+|原因未确认)；尝试 [1-3] 次）$/.test(
                    error.message,
                  )
                    ? error.message
                    : '卡片状态更新失败';
                this.store.event(
                  session.id,
                  'delivery_error',
                  JSON.stringify({
                    id: interaction.id,
                    operation: 'interaction_card_sync',
                    detail,
                  }),
                );
                if (!finished!.includes('超时'))
                  await this.context.send(
                    interactionMessage,
                    `【tab-ai · 卡片状态同步提示】\n${request.kind === 'approval' ? '审批' : '提问'}编号：${interaction.id.slice(0, 8)}\n${finished}。\n原卡片状态未确认更新，旧按钮已失效，请勿重复操作。${request.kind === 'approval' ? '审批结果已记录；是否执行成功请查看工具执行记录。' : ''}`,
                    session.id,
                  );
              }
            })(),
          );
      };
      const finish = (answer?: Answer, error?: Error, alreadyClosed = false) => {
        if (finished) return;
        const timedOut = error instanceof InteractionTimeoutError;
        finished = timedOut
          ? request.kind === 'approval'
            ? '审批已超时，未批准'
            : '提问已超时，未提交回答'
          : error
            ? request.mode === 'async'
              ? '问题已结束，未自动代答'
              : '已结束，未自动批准'
            : answer && 'allow' in answer
              ? approvalDecisionText(answer)
              : answer && 'answers' in answer && answer.action === 'decline'
                ? '已拒绝本次请求'
                : answer && 'answers' in answer && answer.action === 'cancel'
                  ? '已取消本次请求'
                  : '回答已提交';
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        this.pending.delete(interaction.id);
        this.context.questions.clear(interaction.id);
        this.context.events.emit({
          type: 'interaction_changed',
          sessionId: session.id,
          requestId: interaction.id,
        });
        if (!alreadyClosed)
          this.store.event(
            session.id,
            'interaction_closed',
            JSON.stringify({
              id: interaction.id,
              kind: request.kind,
              status: timedOut
                ? 'timed_out'
                : error
                  ? 'cancelled'
                  : answer && 'allow' in answer
                    ? answer.cancel
                      ? 'cancelled'
                      : answer.allow
                        ? 'allowed'
                        : 'denied'
                    : answer && 'answers' in answer && answer.action === 'decline'
                      ? 'denied'
                      : answer && 'answers' in answer && answer.action === 'cancel'
                        ? 'cancelled'
                        : 'answered',
              ...(answer && 'allow' in answer ? { scope: answer.scope ?? 'once' } : {}),
            }),
          );
        if (request.kind === 'approval' && error)
          this.store.approvals.state(interaction.id, timedOut ? 'timed_out' : 'cancelled');
        closeCard();
        if (timedOut) {
          this.store.event(
            session.id,
            'interaction_timeout',
            JSON.stringify({
              id: interaction.id,
              kind: interaction.kind,
              notificationSessionId: session.id,
            }),
          );
          // Independent of model completion and card update: WeCom cannot patch a
          // card proactively, and a failed/late card delivery still needs notice.
          this.trackInteraction(
            this.context.send(interactionMessage, interactionTimeoutText(interaction), session.id),
          );
        }
        if (
          request.mode !== 'async' &&
          session.status === 'waiting' &&
          ![...this.pending.values()].some(
            (p) => p.request.sessionId === session.id && p.request.mode !== 'async',
          )
        ) {
          session.status = 'running';
          this.context.save(session);
        }
        this.context.refresh(session.id);
        if (error) reject(error);
        else
          resolve(
            answer &&
              'allow' in answer &&
              (answer.scope === 'auto' ||
                isTurnScope(answer.scope) ||
                (answer.scope === 'session' &&
                  !request.approvalOptions?.some((o) => o.id === 'session')))
              ? { allow: true }
              : answer!,
          );
      };
      const abort = () => finish(undefined, new Error('交互已取消'));
      const timer = setTimeout(
        () => finish(undefined, new InteractionTimeoutError(session.id, request.kind)),
        Math.max(0, interaction.expiresAt! - Date.now()),
      );
      this.pending.set(interaction.id, {
        request: interaction,
        settle: (answer, alreadyClosed) => finish(answer, undefined, alreadyClosed),
        cancel: () => finish(undefined, new Error('交互已取消')),
      });
      const delegated = this.context.questions.offer(interaction, signal);
      signal.addEventListener('abort', abort, { once: true });
      this.context.events.emit({
        type: 'interaction_changed',
        sessionId: session.id,
        requestId: interaction.id,
      });
      const channel = this.context.channels.get(interactionMessage.route.account);
      let openingPolicy = false;
      this.trackInteraction(
        (async () => {
          try {
            if (delegated) await delegated;
            if (finished) return;
            this.context.continuity.notice(
              session.id,
              interaction.kind === 'approval' ? '需要你审批。' : '有一个问题等待回答。',
              interaction.id,
            );
            await beforeDelivery;
            if (finished) return;
            if ((await this.batchApprovals(interactionMessage, interaction)) || finished) return;
            if (channel && channelCapabilities(channel).interactions)
              delivery = await channel.sendInteraction?.(
                interactionMessage,
                interaction,
                (sender, answer) => {
                  if (
                    sender !== session.route.sender ||
                    !this.context.authorized({
                      ...interactionMessage,
                      route: { ...interactionMessage.route, sender },
                    })
                  )
                    throw new Error('此用户无权回答这个请求。');
                  this.answer(session.id, interaction.id, answer);
                },
                interaction.kind === 'approval' && !interaction.elicitation
                  ? {
                      openExecutionPolicy: async (sender) => {
                        const valid = () => {
                          const latest = this.store.get(session.id);
                          return (
                            !this.context.closing() &&
                            !finished &&
                            !signal.aborted &&
                            this.pending.has(interaction.id) &&
                            Date.now() < interaction.expiresAt! &&
                            sender === session.route.sender &&
                            latest?.routeKey === session.routeKey &&
                            latest.route.sender === session.route.sender &&
                            latest.currentStageId === session.currentStageId &&
                            latest.agent === session.agent &&
                            latest.workspace === session.workspace &&
                            this.context.authorized({
                              ...interactionMessage,
                              route: { ...interactionMessage.route, sender },
                            })
                          );
                        };
                        if (openingPolicy || !valid()) return;
                        openingPolicy = true;
                        try {
                          const job = this.context.policies.showExecutionPolicy(
                            interactionMessage,
                            session.id,
                            undefined,
                            false,
                            valid,
                          );
                          this.trackInteraction(job);
                          await job;
                        } finally {
                          openingPolicy = false;
                        }
                      },
                    }
                  : undefined,
              );
            if (delivery && interaction.kind === 'approval')
              this.store.approvals.notice(
                session.id,
                interaction.id,
                interactionMessage.route.platform,
                'card',
                1,
                'sent',
              );
            if (finished) {
              closeCard();
              return;
            }
            if (delivery) return;
          } catch {
            if (finished || delivery) return;
            if (interaction.kind === 'approval' && channel?.sendInteraction)
              this.store.approvals.notice(
                session.id,
                interaction.id,
                interactionMessage.route.platform,
                'card',
                1,
                'unknown',
              );
            this.store.event(
              session.id,
              'delivery_error',
              '卡片投递失败或结果未知，已改用文字答题方式。',
            );
          }
          await this.context.send(
            interactionMessage,
            interactionText(interaction),
            session.id,
            interaction.kind === 'approval' ? { id: interaction.id, count: 1 } : undefined,
          );
        })(),
      );
    });
  }
  answerFromSession(sessionId: string, id: string, answer: Answer): void {
    const request = this.pending.get(id)?.request;
    if (
      !request ||
      (request.sessionId !== sessionId &&
        !this.context.tasks.isAncestor(sessionId, request.sessionId))
    )
      throw new Error('请求不属于此任务或其子任务');
    this.answer(request.sessionId, id, answer);
  }
  answer(sessionId: string, id: string, answer: Answer): void {
    const pending = this.pending.get(id);
    if (!pending || pending.request.sessionId !== sessionId)
      throw new Error('请求不存在、已结束或不属于当前会话。');
    if (pending.request.expiresAt !== undefined && Date.now() >= pending.request.expiresAt)
      throw new Error('请求已过期，未自动批准。');
    validateAnswer(pending.request, answer);
    const session = this.store.get(sessionId)!;
    const grantTurn = 'allow' in answer && answer.allow && isTurnScope(answer.scope);
    const grantSession = 'allow' in answer && answer.allow && answer.scope === 'session';
    if (pending.request.kind === 'approval') {
      this.store.atomic(() => {
        const { approvalRisk: risk, approvalOffer, approvalRunId } = pending.request;
        if (
          (grantTurn || grantSession) &&
          (!approvalOffer ||
            approvalOffer.epoch !== this.store.approvals.control(sessionId).epoch ||
            (grantSession && this.context.policies.releasePending(sessionId)))
        )
          throw Error('授权已失效，请刷新后仅处理本次请求。');
        this.approvals.decide(session, pending.request, answer, 'human');
        if (
          grantTurn ||
          (grantSession &&
            risk?.scope &&
            eligibleApproval(risk) &&
            approvalRunId &&
            this.approvals.reuseEnabled(session, risk))
        ) {
          if (
            !risk?.scope ||
            !eligibleTurnGrant(risk) ||
            (answer.scope === 'directory') !== !!risk.scope.directory ||
            !this.approvals.reuseEnabled(session, risk) ||
            !risk.category ||
            !approvalRunId
          )
            throw Error('授权已失效，请刷新后仅处理本次请求。');
          this.store.approvals.grant(
            session.id,
            approvalBoundary(session),
            risk.category,
            pending.request.id,
            approvalRunId,
            risk.scope,
            grantSession ? 'session' : 'turn',
          );
        }
        this.store.event(
          sessionId,
          'decision',
          JSON.stringify({ id, answer, source: 'human', risk: pending.request.approvalRisk }),
        );
      });
    } else {
      this.store.event(sessionId, 'decision', JSON.stringify({ id, answer }));
      this.context.questions.remember(pending.request, answer);
    }
    pending.settle(answer);
    if (grantTurn || grantSession) this.settleMatchingPendingApprovals(sessionId, id);
  }

  private settleMatchingPendingApprovals(sessionId: string, id: string) {
    for (const [otherId, entry] of [...this.pending.entries()]) {
      const { request } = entry;
      if (otherId === id || request.sessionId !== sessionId || request.kind !== 'approval')
        continue;
      const latest = this.store.get(sessionId);
      if (!latest) return;
      const matched = this.approvals.automatic(latest, request);
      if (matched?.source !== 'grant') continue;
      this.decideAutomatic(latest, request, matched, true);
      entry.settle({ allow: true }, true);
    }
  }

  private decideAutomatic(
    session: Session,
    interaction: Interaction,
    automatic: NonNullable<ReturnType<ApprovalService['automatic']>>,
    pending = false,
  ) {
    this.store.atomic(() => {
      this.approvals.decide(
        session,
        interaction,
        { allow: true },
        automatic.source,
        automatic.grantId,
      );
      if (!pending)
        this.store.event(
          session.id,
          'interaction',
          JSON.stringify({ ...interaction, approvalEvidence: undefined }),
        );
      this.store.event(
        session.id,
        'decision',
        JSON.stringify({
          id: interaction.id,
          answer: { allow: true },
          automatic: true,
          source: automatic.source,
          risk: interaction.approvalRisk,
          grantId: automatic.grantId,
        }),
      );
      this.store.event(
        session.id,
        'interaction_closed',
        JSON.stringify({
          id: interaction.id,
          kind: 'approval',
          status: 'allowed',
          scope: 'once',
          automatic: true,
        }),
      );
    });
  }

  // Collapse ordinary notifications only. Each RPC retains its own deadline and decision.
  private batchApprovals(message: Incoming, request: Interaction): Promise<boolean> {
    const wait = this.context.config.approvalBatchMs ?? 2000;
    if (
      !wait ||
      message.route.platform === 'local' ||
      request.kind !== 'approval' ||
      request.elicitation ||
      !request.approvalRisk?.scope ||
      request.approvalRisk.level === 'high' ||
      !request.expiresAt ||
      request.expiresAt - Date.now() < 30000
    )
      return Promise.resolve(false);
    const key = JSON.stringify([
      request.sessionId,
      request.approvalRunId,
      request.approvalBoundary,
      message.route,
    ]);
    return new Promise((resolve) => {
      let batch = this.approvalBatches.get(key);
      if (!batch) {
        batch = [];
        this.approvalBatches.set(key, batch);
        setTimeout(() => {
          this.approvalBatches.delete(key);
          const live = batch!.filter(
            ({ request: r }) => this.pending.has(r.id) && r.expiresAt! > Date.now(),
          );
          if (live.length > 1) {
            const details = live.map(({ request: r }) => interactionText(r)).join('\n\n');
            this.trackInteraction(
              this.context.send(
                message,
                '有 ' +
                  live.length +
                  ' 项待审批，可按授权范围处理。也可在网页「审批与记录」中查看。\n\n' +
                  (Buffer.byteLength(details) > 3500
                    ? '详情较长，请使用 /tab pending 查看全部待办。\n' +
                      live
                        .slice(0, 8)
                        .map(({ request: r }) => '/tab inspect ' + r.id)
                        .join('\n')
                    : details),
                request.sessionId,
                { id: live[0]!.request.id, count: live.length },
              ),
            );
            this.store.event(
              request.sessionId,
              'system',
              JSON.stringify({ type: 'approval_digest', ids: live.map((x) => x.request.id) }),
            );
          }
          for (const item of batch!) item.finish(live.length > 1);
        }, wait);
      }
      batch.push({ request, finish: resolve });
    });
  }
}
