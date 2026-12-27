import { presetLabels } from '../../web/public/approval-labels.js';
import {
  executionPolicySchema,
  defaultExecutionPolicyFor,
  isSessionPlanMode,
  executionPresets,
  executionLabel,
  executionPlan,
  executionControl,
  executionBoundaries,
  validateExecutionPolicy,
  type ExecutionCapabilities,
  type ExecutionPolicy,
} from '../execution-policy.js';
import {
  approvalBoundary,
  approvalControlMode,
  approvalControlModes,
  type ApprovalMode,
} from '../approval-control.js';
import { approvalModes, selectedApprovalPolicy, manualApprovalPolicy } from '../approval-policy.js';
import { randomUUID } from 'node:crypto';
import type { Store } from '../store.js';
import {
  type AgentAdapter,
  type AgentKind,
  type Incoming,
  type Interaction,
  type Session,
} from '../types.js';
import { draftSession } from '../session-settings.js';
import { managementRevision } from '../management-view.js';
import type { ManagementButton } from '../types.js';

type PlanToggle = 'enter' | 'restore';

interface PolicyContext {
  active(id: string): boolean;
  locked(id: string): boolean;
  closing(): boolean;
  signal: AbortSignal;
  request(id: string): Interaction | undefined;
  refresh(id: string): void;
  authorized(message: Incoming): boolean;
  send(message: Incoming, text: string, id: string): Promise<void>;
  sendManagement(
    message: Incoming,
    text: string,
    id: string,
    action: string,
    buttons: ManagementButton[],
  ): Promise<void>;
}

export class ExecutionPolicyController {
  constructor(
    private readonly store: Store,
    private readonly agents: Record<AgentKind, AgentAdapter>,
    private readonly context: PolicyContext,
  ) {}
  private releaseAfterRun = new Set<string>();
  private nativeApprovalModes = new Map<string, string[]>();

  releasePending(id: string) {
    return this.releaseAfterRun.has(id);
  }
  consumeRelease(id: string) {
    return this.releaseAfterRun.delete(id);
  }
  private executionCapabilities = new Map<string, ExecutionCapabilities>();
  private executionKey(session: Session) {
    return JSON.stringify([session.id, session.agent, session.currentStageId, session.workspace]);
  }
  async validateDraftPolicy(agent: AgentKind, workspace: string, policy: ExecutionPolicy) {
    validateExecutionPolicy(
      policy,
      await this.readExecutionCapabilities(draftSession(agent, workspace)),
    );
  }
  private async readExecutionCapabilities(session: Session): Promise<ExecutionCapabilities> {
    const adapter = this.agents[session.agent];
    return adapter.executionCapabilities
      ? await adapter.executionCapabilities(
          session,
          AbortSignal.any([this.context.signal, AbortSignal.timeout(15_000)]),
        )
      : {
          presets: ['inherit'] as const,
          boundaries: ['inherit'] as const,
          source: 'unavailable',
          detail: '此适配器尚未提供执行策略能力；可继续使用现有审批设置。',
        };
  }
  async loadExecutionCapabilities(id: string) {
    const session = this.store.get(id);
    if (!session) throw Error('会话不存在');
    const caps = await this.readExecutionCapabilities(session);
    const current = this.store.get(id);
    if (!current || this.executionKey(current) !== this.executionKey(session))
      throw Error('会话已变化，请重新读取执行能力');
    this.executionCapabilities.set(this.executionKey(session), {
      ...caps,
      presets: [...caps.presets],
      boundaries: [...caps.boundaries],
    });
    return this.approvalPolicyInfo(id);
  }
  async showExecutionPolicy(
    message: Incoming,
    sessionId: string,
    selectedPreset?: string,
    refresh = false,
    valid: () => boolean = () => true,
  ): Promise<void> {
    let info = this.approvalPolicyInfo(sessionId);
    let probeFailed = false;
    if (refresh || !info.executionCapabilities) {
      try {
        await this.loadExecutionCapabilities(sessionId);
      } catch {
        probeFailed = true;
      }
    }
    // Capability discovery is asynchronous. Never deliver a stale card to a
    // successor session/stage after an approval has ended or its route changed.
    if (!valid()) return;
    info = this.approvalPolicyInfo(sessionId);
    const caps = probeFailed ? undefined : info.executionCapabilities;
    if (selectedPreset && !caps?.presets.includes(selectedPreset as ExecutionPolicy['preset']))
      selectedPreset = undefined;
    const session = this.store.get(sessionId)!;
    const active = this.context.active(sessionId);
    const unavailable =
      this.unavailableForExecutionPolicy(session) ||
      (!active && ['running', 'waiting'].includes(session.status));
    const choices: ManagementButton[] = caps
      ? selectedPreset
        ? executionBoundaries
            .filter(
              (b) =>
                caps.boundaries.includes(b.id) &&
                !caps.unsupported?.some(
                  (x) => x.preset === selectedPreset && x.boundary === b.id,
                ) &&
                (selectedPreset !== 'inherit' || b.id === 'inherit'),
            )
            .map((b) => ({
              label: b.label,
              command: `/tab approval execution ${selectedPreset} ${b.id}`,
              mutation: true,
              ...(unavailable
                ? { disabledReason: '请先结束维护、接力或原生接管，并打开会话。' }
                : {}),
            }))
        : executionPresets
            .filter((p) => caps.presets.includes(p.id))
            .map((p) => ({ label: p.label, command: `/tab approval execution-menu ${p.id}` }))
      : [];
    return this.context.sendManagement(
      message,
      `本会话执行策略：${info.executionLabel}\n${selectedPreset ? executionPresets.find((p) => p.id === selectedPreset)?.description + '\n请选择执行范围，点击后保存。' : '先选择策略，再选择执行范围；只影响本会话。'}\n${info.pendingExecutionLabel ? `待应用：${info.pendingExecutionLabel}。\n` : ''}${unavailable ? '当前暂不能修改策略。\n' : active ? '当前轮执行中，提交的新策略将排队，不改变本轮审批。打开设置不会批准当前请求。\n' : ''}${probeFailed ? '读取 Agent 能力失败，原设置未改变；请刷新重试或查看现有审批设置。' : (caps?.detail ?? '未核验选项不提供。')}\n最近原生回执：${info.nativeState?.policy ?? '未确认'} · 沙箱 ${info.nativeState?.sandbox ?? '未上报'}\n${info.nativeState?.verification === 'launch-configured' ? '仅确认启动配置，原生未提供完整边界回执。' : ''}`,
      sessionId,
      'approval',
      [
        ...choices,
        { label: '刷新 Agent 能力', command: '/tab approval execution-options' },
        { label: '更多审批设置', command: '/tab approval' },
      ],
    );
  }
  private unavailableForExecutionPolicy(session: Session): boolean {
    return (
      this.context.closing() ||
      !!session.operation ||
      ['detached', 'closed'].includes(session.status) ||
      this.context.locked(session.id)
    );
  }
  async setFutureTurnPolicy(
    id: string,
    requestId: string,
    preset: 'native-auto' | 'quiet' | 'risk' | 'ask',
    revision: string,
  ) {
    const request = this.context.request(requestId);
    const choice = request?.futureTurnChoice;
    const session = this.store.get(id);
    const control = this.store.approvals.control(id);
    if (
      !session ||
      !choice ||
      !request ||
      request.sessionId !== id ||
      request.kind !== 'approval' ||
      !this.context.active(id) ||
      session.pendingExecutionPolicy ||
      control.paused ||
      control.epoch !== choice.epoch ||
      request.approvalBoundary !== approvalBoundary(session) ||
      !request.expiresAt ||
      request.expiresAt <= Date.now()
    )
      throw Error('审批请求或会话状态已变化，未设置后续轮次。');
    const caps = this.executionCapabilities.get(this.executionKey(session));
    if (!caps) throw Error('请先核验当前 Agent 的审批能力');
    const policy = { version: 1, preset, boundary: choice.boundary } as const;
    validateExecutionPolicy(policy, caps);
    // Queue only. The native RPC still requires its own independent answer.
    return this.setExecutionPolicy(id, policy, revision);
  }
  async setPlanMode(id: string, enabled: boolean) {
    const session = this.store.get(id);
    if (!session) throw Error('会话不存在');
    if (this.context.active(id) || ['running', 'waiting'].includes(session.status))
      throw Error('请等待当前轮结束后再切换规划模式');
    if (this.unavailableForExecutionPolicy(session))
      throw Error('请先打开会话并结束维护、接力或原生接管后再切换规划模式');
    if (isSessionPlanMode(session) === enabled) return { ok: true, planMode: enabled, session };

    const revision = managementRevision(session);
    const previous = session.previousWriteMode;
    if (enabled) {
      if (session.agent === 'claude' || session.agent === 'agy') {
        await this.setApprovalPolicy(id, 'plan', revision, false, undefined, 'enter');
      } else {
        const preset = session.executionPolicy?.preset;
        await this.setExecutionPolicy(
          id,
          {
            version: 1,
            preset: preset && preset !== 'inherit' ? preset : 'ask',
            boundary: 'read-only',
          },
          revision,
          'enter',
        );
      }
    } else {
      const policy =
        previous?.executionPolicy ??
        (previous?.approvalPolicy ? undefined : defaultExecutionPolicyFor(session.agent));
      if (policy) await this.setExecutionPolicy(id, policy, revision, 'restore');
      else
        await this.setApprovalPolicy(
          id,
          previous?.approvalPolicy ?? 'native',
          revision,
          false,
          undefined,
          'restore',
        );
    }
    const current = this.store.get(id)!;
    return { ok: true, planMode: isSessionPlanMode(current), session: current };
  }

  // Commit the snapshot with the policy, after any asynchronous checks. Explicit
  // policy edits also supersede a toggle's saved settings.
  private updateWriteMode(session: Session, planToggle?: PlanToggle) {
    if (planToggle === 'enter') {
      session.previousWriteMode = {
        executionPolicy: session.executionPolicy && { ...session.executionPolicy },
        approvalPolicy: session.approvalPolicy,
      };
    } else delete session.previousWriteMode;
  }

  async setExecutionPolicy(
    id: string,
    input: ExecutionPolicy,
    revision: string,
    planToggle?: PlanToggle,
  ) {
    const initial = this.store.get(id);
    if (!initial) throw Error('会话不存在');
    if (managementRevision(initial) !== revision) throw Error('会话已变化，请刷新执行策略');
    if (this.unavailableForExecutionPolicy(initial))
      throw Error('请先结束维护、接力或原生接管，并打开会话后再修改执行策略');
    const policy = executionPolicySchema.parse(input);

    if (this.context.active(id)) return this.queueExecutionPolicy(initial, policy);
    if (['running', 'waiting'].includes(initial.status))
      throw Error('请先结束当前执行、审批或原生接管后再修改执行策略');
    await this.applyExecutionPolicy(
      id,
      policy,
      (current) => managementRevision(current) === revision && !this.context.active(id),
      undefined,
      planToggle,
    );
    return this.approvalPolicyInfo(id);
  }

  private queueExecutionPolicy(initial: Session, policy: ExecutionPolicy) {
    const id = initial.id;
    const pending = {
      id: randomUUID(),
      policy,
      executionKey: this.executionKey(initial),
      routeKey: initial.routeKey,
    };
    initial.pendingExecutionPolicy = pending;
    delete initial.executionPolicyQueueResult;
    this.store.atomic(() => {
      this.store.save(initial);
      this.store.event(
        id,
        'system',
        JSON.stringify({
          type: 'execution_policy_queued',
          requestId: pending.id,
          policy,
          label: executionLabel(policy),
        }),
      );
    });
    this.context.refresh(id);
    return this.approvalPolicyInfo(id);
  }
  private async applyExecutionPolicy(
    id: string,
    policy: ExecutionPolicy,
    currentAllowed: (s: Session) => boolean,
    requestId?: string,
    planToggle?: PlanToggle,
  ) {
    const requireCurrent = () => {
      const current = this.store.get(id);
      if (
        !current ||
        this.unavailableForExecutionPolicy(current) ||
        ['running', 'waiting'].includes(current.status) ||
        !currentAllowed(current)
      )
        throw Error('会话状态已变化；设置未改变');
      return current;
    };
    requireCurrent();
    await this.loadExecutionCapabilities(id);
    const current = requireCurrent();
    const capabilities = this.executionCapabilities.get(this.executionKey(current))!;
    if (planToggle === undefined || this.agents[current.agent].executionCapabilities) {
      if (
        planToggle === 'enter' &&
        (!capabilities.presets.includes(policy.preset) ||
          capabilities.unsupported?.some(
            (item) => item.preset === policy.preset && item.boundary === 'read-only',
          ))
      )
        policy.preset = 'ask';
      validateExecutionPolicy(
        policy,
        planToggle === 'enter' && capabilities.readOnlyTools
          ? { ...capabilities, boundaries: [...capabilities.boundaries, 'read-only'] }
          : capabilities,
      );
    }
    // Drain the idle native worker before committing a new policy. A resumed
    // native context keeps its ID; only the transport process is replaced.
    await this.agents[current.agent].release?.(id);
    const latest = requireCurrent();
    this.store.approvals.revoke(id);
    this.updateWriteMode(latest, planToggle);
    latest.executionPolicy = policy;
    latest.approvalControl = {
      mode: executionControl(policy),
      revision: (latest.approvalControl?.revision ?? 0) + 1,
    };
    // The structured policy is authoritative. Clear stale agent-specific values.
    delete latest.approvalPolicy;
    delete latest.nativeApprovalState;
    delete latest.pendingExecutionPolicy;
    if (requestId)
      latest.executionPolicyQueueResult = {
        id: requestId,
        state: 'applied',
        message: `已保存排队的执行策略：${executionLabel(policy)}。下一轮启动时核验。`,
      };
    else delete latest.executionPolicyQueueResult;
    this.store.save(latest);
    this.store.event(
      id,
      'system',
      JSON.stringify({
        type: 'execution_policy_changed',
        agent: latest.agent,
        stageId: latest.currentStageId,
        revision: latest.approvalControl.revision,
        policy,
        plan: executionPlan(latest),
        resolvedBy: capabilities.source,
        label: executionLabel(policy),
        scope: 'session',
        effective: 'pending_native_start',
      }),
    );
    this.context.refresh(id);
  }
  async applyPendingExecutionPolicy(id: string, ownsTurn: () => boolean): Promise<void> {
    while (ownsTurn() && !this.context.closing()) {
      const current = this.store.get(id);
      const pending = current?.pendingExecutionPolicy;
      if (!current || !pending) return;
      const sameRoute = (s: Session) =>
        s.routeKey === pending.routeKey &&
        this.store.current(s.route)?.id === s.id &&
        this.context.authorized({ id: '', route: s.route, text: '' });
      const mayApply = (s: Session) =>
        ownsTurn() &&
        sameRoute(s) &&
        this.executionKey(s) === pending.executionKey &&
        s.pendingExecutionPolicy?.id === pending.id;
      try {
        await this.applyExecutionPolicy(id, pending.policy, mayApply, pending.id);
      } catch {
        if (this.context.closing()) return;
        const latest = this.store.get(id);
        if (!latest || latest.pendingExecutionPolicy?.id !== pending.id) continue;
        delete latest.pendingExecutionPolicy;
        latest.executionPolicyQueueResult = {
          id: pending.id,
          state: 'failed',
          message: '排队的执行策略未生效：无法核验所选配置或会话已变化。原策略未改变。',
        };
        this.store.atomic(() => {
          this.store.save(latest);
          this.store.event(
            id,
            'system',
            JSON.stringify({
              type: 'execution_policy_queue_failed',
              requestId: pending.id,
              policy: pending.policy,
            }),
          );
        });
        this.context.refresh(id);
      }
      const latest = this.store.get(id);
      const result = latest?.executionPolicyQueueResult;
      if (latest && result?.id === pending.id && sameRoute(latest))
        await this.context.send(
          { id: randomUUID(), route: latest.route, text: '' },
          result.message,
          id,
        );
    }
  }
  approvalPolicyInfo(id: string) {
    const session = this.store.get(id);
    if (!session) throw Error('会话不存在');
    const nativeKey = JSON.stringify([
      id,
      session.agent,
      session.currentStageId,
      session.workspace,
    ]);
    const observed =
      session.nativeApprovalState?.agent === session.agent &&
      session.nativeApprovalState.stageId === session.currentStageId &&
      session.nativeApprovalState.nativeId === session.nativeId &&
      (!session.executionPolicy ||
        session.nativeApprovalState.executionRevision === session.approvalControl?.revision)
        ? session.nativeApprovalState
        : undefined;
    return {
      executionPolicy: session.executionPolicy,
      grants: this.store.approvals.list(id, approvalBoundary(session)),
      automation: this.store.approvals.control(id),
      releasePending: this.releaseAfterRun.has(id),
      executionLabel: executionLabel(session.executionPolicy),
      pendingExecutionPolicy: session.pendingExecutionPolicy?.policy,
      pendingExecutionRequestId: session.pendingExecutionPolicy?.id,
      executionPolicyQueueResult: session.executionPolicyQueueResult,
      pendingExecutionLabel:
        session.pendingExecutionPolicy && executionLabel(session.pendingExecutionPolicy.policy),
      executionPlan: executionPlan(session),
      executionCapabilities: this.executionCapabilities.get(this.executionKey(session)),
      executionPresets,
      executionBoundaries,
      manualNativeMode: manualApprovalPolicy(session.agent),
      frameworkMode: approvalControlMode(session),
      frameworkModes: approvalControlModes,
      nativeSource:
        session.approvalPolicy &&
        session.approvalPolicy !== 'native' &&
        session.approvalPolicy !== 'auto-allow'
          ? 'session'
          : 'inherit',
      nativeState: observed,
      coverage: '仅接管原生送达的审批请求；不保证每个原生工具都经过框架。',
      nativeModes: approvalModes(session.agent).filter(
        (m) =>
          m.id === 'native' ||
          (this.nativeApprovalModes.get(nativeKey) ?? observed?.modes ?? []).includes(m.id),
      ),
      nativeOptionsLoaded: this.nativeApprovalModes.has(nativeKey) || !!observed?.modes?.length,
      legacyAuto: session.approvalPolicy === 'auto-allow',
      mode: selectedApprovalPolicy(session),
      defaulted: !session.executionPolicy && session.approvalPolicy === undefined,
      modes: approvalModes(session.agent),
      revision: managementRevision(session),
      canRevoke: !!this.agents[session.agent].release,
    };
  }
  async loadNativeApprovalModes(id: string) {
    const session = this.store.get(id);
    if (!session) throw Error('会话不存在');
    const key = JSON.stringify([id, session.agent, session.currentStageId, session.workspace]);
    const adapter = this.agents[session.agent];
    if (!adapter.approvalModes) {
      this.nativeApprovalModes.set(key, []);
      return this.loadExecutionCapabilities(id);
    }
    const modes = await adapter.approvalModes(
      session,
      AbortSignal.any([this.context.signal, AbortSignal.timeout(10_000)]),
    );
    const current = this.store.get(id);
    if (
      !current ||
      current.agent !== session.agent ||
      current.currentStageId !== session.currentStageId ||
      current.workspace !== session.workspace
    )
      throw Error('会话已变化，请重新读取原生能力');
    this.nativeApprovalModes.set(key, modes);
    return this.loadExecutionCapabilities(id);
  }
  controlApprovals(
    id: string,
    revision: string,
    epoch: number,
    action: 'pause' | 'resume' | 'revoke',
    grantId?: string,
  ) {
    const session = this.store.get(id);
    if (
      !session ||
      managementRevision(session) !== revision ||
      this.store.approvals.control(id).epoch !== epoch
    )
      throw Error('授权状态已变化，请刷新。');
    this.store.atomic(() => {
      if (action === 'revoke') {
        if (
          !grantId ||
          !this.store.approvals.list(id, approvalBoundary(session)).some((g) => g.id === grantId)
        )
          throw Error('授权已失效或不属于本会话');
        this.store.approvals.revoke(id, grantId);
      } else this.store.approvals.setPaused(id, action === 'pause');
      this.store.event(id, 'system', JSON.stringify({ type: 'approval_control', action, grantId }));
    });
    this.context.refresh(id);
    return this.approvalPolicyInfo(id);
  }
  async setApprovalPolicy(
    id: string,
    mode: string,
    revision: string,
    revoke = false,
    frameworkMode?: ApprovalMode,
    planToggle?: PlanToggle,
  ) {
    const session = this.store.get(id);
    if (!session) throw Error('会话不存在');
    if (revoke) {
      if (managementRevision(session) !== revision) throw Error('会话状态已变化，请刷新审批设置');
      this.store.approvals.revoke(id);
      if (this.context.active(id)) this.releaseAfterRun.add(id);
      else await this.agents[session.agent].release?.(id);
      this.store.event(
        id,
        'system',
        '已撤销框架临时授权，审批策略与排队设置不变。原生实例内许可需等实例退出。',
      );
      return this.approvalPolicyInfo(id);
    }
    const previousControl = approvalControlMode(session);
    if (
      !frameworkMode &&
      !revoke &&
      previousControl === 'risk-based' &&
      mode === manualApprovalPolicy(session.agent)
    )
      frameworkMode = 'manual';
    const clearAuto = frameworkMode === 'manual' && previousControl === 'risk-based';
    if (
      !clearAuto &&
      (this.context.active(id) ||
        session.operation ||
        ['running', 'waiting', 'detached'].includes(session.status))
    )
      throw Error('请先结束当前任务或审批，并从原生终端交回后再修改授权');
    if (managementRevision(session) !== revision) throw Error('会话状态已变化，请刷新审批设置');
    if (
      !approvalModes(session.agent).some((m) => m.id === mode) &&
      !(planToggle === 'restore' && mode === 'native')
    )
      throw Error('此 Agent 不支持所选审批策略');
    if (
      frameworkMode === 'native' &&
      mode !== 'native' &&
      !this.approvalPolicyInfo(id).nativeModes.some((m) => m.id === mode)
    )
      throw Error('请先读取当前 Agent 支持的原生策略；未更改设置');
    this.store.approvals.revoke(id);
    this.updateWriteMode(session, planToggle);
    if (clearAuto && session.executionPolicy)
      session.executionPolicy = { ...session.executionPolicy, preset: 'ask' };
    else delete session.executionPolicy;
    session.approvalControl = {
      mode: frameworkMode ?? 'native',
      revision: (session.approvalControl?.revision ?? 0) + 1,
    };
    delete session.nativeApprovalState;
    if (mode === 'native' && session.agent !== 'codex' && session.agent !== 'traecli')
      delete session.approvalPolicy;
    else session.approvalPolicy = mode;
    if (clearAuto) session.approvalPolicy = manualApprovalPolicy(session.agent);
    if (session.pendingExecutionPolicy) {
      session.executionPolicyQueueResult = {
        id: session.pendingExecutionPolicy.id,
        state: 'superseded',
        message: '排队的执行策略已被新的审批设置替换。',
      };
      delete session.pendingExecutionPolicy;
    }
    this.store.save(session);
    this.store.event(
      id,
      'system',
      '已修改本会话审批策略：' + mode + '；原临时授权已清除，仅影响此 session。',
    );
    if (!this.context.active(id)) await this.agents[session.agent].release?.(id);
    this.context.refresh(id);
    return this.approvalPolicyInfo(id);
  }

  async command(
    message: Incoming,
    current: Session,
    args: string[],
    reply: (text: string) => Promise<void>,
  ): Promise<void> {
    const sub = args[0];
    if (['pause', 'resume', 'grants', 'revoke'].includes(sub ?? '')) {
      const info = this.approvalPolicyInfo(current.id);
      if (sub === 'grants')
        return reply(
          (info.automation.paused ? '框架自动批准已暂停。' : '') +
            (info.grants
              .map(
                (g) =>
                  (g.persistence === 'session' ? '本会话 · ' : '本轮 · ') +
                  g.label +
                  ' · /tab approval revoke ' +
                  g.id,
              )
              .join('\n') || '没有生效的框架授权。'),
        );
      this.controlApprovals(
        current.id,
        info.revision,
        info.automation.epoch,
        sub as 'pause' | 'resume' | 'revoke',
        args[1],
      );
      return reply(
        sub === 'pause'
          ? '已暂停框架自动批准。原生已授权限不受影响。'
          : sub === 'resume'
            ? '已恢复框架审批策略，不恢复旧授权。'
            : '已撤销此授权，独立的分级规则不变。',
      );
    }
    if (sub === 'execution') {
      if (!args[1] || args.length > 3)
        throw Error(
          '用法：/tab approval execution <inherit|ask|risk|native-auto|quiet> [inherit|read-only|workspace|sandbox|unrestricted]',
        );
      const policy = executionPolicySchema.parse({
        preset: args[1],
        boundary: args[2] ?? 'inherit',
      });
      const saved = await this.setExecutionPolicy(current.id, policy, managementRevision(current));
      if (saved.pendingExecutionPolicy)
        return this.context.send(
          message,
          `执行策略已排队：${saved.pendingExecutionLabel}。当前轮和已有审批不变，下一轮开始前应用。`,
          current.id,
        );
    } else if (sub === 'mode') {
      if (!['risk-based', 'manual', 'native'].includes(args[1] ?? '') || args.length !== 2)
        throw Error('用法：/tab approval mode risk-based|manual|native');
      await this.setApprovalPolicy(
        current.id,
        args[1] === 'native' ? 'native' : manualApprovalPolicy(current.agent),
        managementRevision(current),
        false,
        args[1] as ApprovalMode,
      );
    } else if (sub === 'use') {
      if (!args[1] || args.length !== 2) throw Error('请选择已读取的原生策略');
      await this.setApprovalPolicy(
        current.id,
        args[1],
        managementRevision(current),
        false,
        'native',
      );
    } else if (sub === 'native-options') {
      if (args.length !== 1) throw Error('用法：/tab approval native-options');
      try {
        await this.loadNativeApprovalModes(current.id);
      } catch {
        return reply(
          '无法读取当前原生选项，原设置未改变。可使用 Agent 默认设置，或检查原生命令后重试。',
        );
      }
    } else if (sub && !['native-menu', 'execution-menu', 'execution-options'].includes(sub)) {
      if (args.length !== 1)
        throw Error('用法：/tab approval [mode|native-menu|native-options|use|clear]');
      if (sub === 'auto-allow')
        throw Error('全部自动允许已不再提供，请使用 /tab approval mode risk-based。');
      await this.setApprovalPolicy(
        current.id,
        sub === 'clear' ? selectedApprovalPolicy(current) : sub,
        managementRevision(current),
        sub === 'clear',
      );
    }
    const info = this.approvalPolicyInfo(current.id);
    if (sub === 'execution-options' || sub === 'execution-menu' || sub === 'execution')
      return this.showExecutionPolicy(
        message,
        current.id,
        sub === 'execution-menu' ? args[1] : undefined,
        sub === 'execution-options',
      );
    if (sub === 'native-menu' || sub === 'native-options') {
      const actual = info.nativeState;
      const text = `原生策略 · ${current.agent}\n配置来源：${info.nativeSource === 'inherit' ? '沿用原生' : '本会话指定'}\n原生最近回执：审批 ${actual?.policy ?? '未确认'} · 审查者 ${actual?.reviewer ?? '未上报'} · 沙箱 ${actual?.sandbox ?? '未上报'}\n\n沿用原生无需再选择，不写入全局/项目配置；只有需要修改时，读取本版本支持的选项并保存。本会话指定将在下一轮由原生回执确认。`;
      return this.context.sendManagement(message, text, current.id, 'approval', [
        {
          label: presetLabels.inherit + '并保存',
          command: '/tab approval mode native',
          mutation: true,
        },
        { label: '读取本版本可选策略', command: '/tab approval native-options' },
        ...info.nativeModes
          .filter((m) => m.id !== 'native')
          .map((m) => ({
            label: `本会话使用 · ${m.label}`,
            command: '/tab approval use ' + m.id,
            mutation: true,
          })),
        { label: '返回审批方式', command: '/tab approval' },
      ]);
    }
    return this.context.sendManagement(
      message,
      `本会话审批方式：${info.frameworkModes.find((m) => m.id === info.frameworkMode)?.label}\n\n${info.coverage}\n${info.legacyAuto ? '旧版全部自动允许已停止自动放行，请选择新的审批方式。\n' : ''}\n常规操作自动批准会核验普通文件读写、只读命令及隔离环境中的项目检查。额外权限、高风险及未知请求仍需确认。不自动回答提问和登录授权。人工确认仅针对送达框架的请求。原生策略可直接沿用，或展开本会话指定。授权只在当前 Session 和执行阶段生效，不共享给父子任务。`,
      current.id,
      'approval',
      [
        { label: '执行策略与范围 · 查看或修改', command: '/tab approval execution-menu' },
        { label: presetLabels.risk, command: '/tab approval mode risk-based', mutation: true },
        { label: presetLabels.ask, command: '/tab approval mode manual', mutation: true },
        { label: '原生策略 · 查看或修改', command: '/tab approval native-menu' },
        { label: '清除本会话临时授权', command: '/tab approval clear', mutation: true },
      ],
    );
  }
}
