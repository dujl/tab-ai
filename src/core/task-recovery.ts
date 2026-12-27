import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Store } from './store.js';
import type { Tasks } from './tasks.js';
import type { AgentAdapter, AgentKind, AgentSettings } from './types.js';
import { defaultModelSettings } from '../agents/app-server-models.js';
import { taskExecutionKey, type TaskRecoveryAttempt } from './task-failure.js';
import { resolveAgentSettings, type SessionSettings } from './session-settings.js';

export const recoveryInputSchema = z
  .object({
    failureId: z.string().uuid(),
    key: z.string().min(1).max(100),
    expectedStageId: z.string().min(1),
    expectedRevision: z.number().int().min(0),
    action: z.enum(['default-model', 'model', 'retry', 'reconcile']),
    model: z.string().min(1).max(256).optional(),
    text: z.string().max(16000).optional(),
  })
  .strict();
export type RecoveryInput = z.infer<typeof recoveryInputSchema>;

export class TaskRecovery {
  private jobs = new Map<string, Promise<TaskRecoveryAttempt>>();
  private shutdown = new AbortController();
  constructor(
    private store: Store,
    private tasks: Tasks,
    private settings: SessionSettings,
    private agents: Record<AgentKind, AgentAdapter>,
    private active: (id: string) => boolean,
    private stopping: () => boolean,
    private options: {
      transientRetries?: number;
      transientDelayMs?: number;
      maxRepairs?: number;
    } = {},
  ) {}
  async prepare(agent: AgentKind, workspace: string, settings?: AgentSettings) {
    const adapter = this.agents[agent];
    if (!adapter.executionConfig) return { ...(settings ? { settings } : {}) };
    const now = Date.now(),
      id = randomUUID();
    const route = {
      platform: 'local' as const,
      account: 'dashboard',
      conversation: id,
      thread: '',
      sender: 'local-owner',
    };
    const session = {
      id,
      route,
      routeKey: id,
      agent,
      workspace,
      status: 'idle' as const,
      createdAt: now,
      updatedAt: now,
    };
    const config = await adapter.executionConfig(
      session,
      AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(20000)]),
    );
    if (this.stopping()) throw Error('服务正在关闭');
    if (!settings && !config.model) return { executionConfig: config };
    const models = await this.settings.draftModels(agent, workspace);
    if (this.stopping()) throw Error('服务正在关闭');
    if (settings)
      return { settings: resolveAgentSettings(settings, models), executionConfig: config };
    if (
      models.some(
        (m) =>
          m.id === config.model &&
          (!config.provider || !m.provider || m.provider === config.provider),
      )
    )
      return { executionConfig: config };
    const fallback = defaultModelSettings(models, config);
    return {
      settings: fallback,
      executionConfig: config,
      modelFallback: { from: config.model!, model: fallback.model, at: Date.now() },
    };
  }
  async diagnose(caller: string, taskId: string) {
    const session = this.tasks.controlSession(caller, taskId);
    const failure = this.tasks.ensureFailure(taskId);
    const stageId = session.currentStageId,
      revision = session.settingsRevision ?? 0;
    const signal = AbortSignal.any([this.shutdown.signal, AbortSignal.timeout(20000)]);
    let config = session.executionConfig,
      models: Awaited<ReturnType<SessionSettings['draftModels']>> = [],
      error: string | undefined;
    try {
      const adapter = this.agents[session.agent];
      if (adapter.executionConfig) config = await adapter.executionConfig(session, signal);
      models = await this.settings.draftModels(session.agent, session.workspace);
    } catch (e) {
      error = e instanceof Error ? e.message : '模型目录读取失败';
    }
    const current = this.tasks.controlSession(caller, taskId);
    if (
      current.currentStageId !== stageId ||
      (current.settingsRevision ?? 0) !== revision ||
      current.workspace !== session.workspace ||
      this.stopping()
    )
      throw Error('诊断期间执行配置或会话绑定已变化，请重新诊断。');
    return {
      taskId,
      sessionId: current.id,
      failure,
      effective: {
        ...config,
        model: current.settings?.model ?? config?.model,
        provider: current.settings?.provider ?? config?.provider,
      },
      models,
      catalogError: error,
      expectedStageId: stageId,
      expectedRevision: revision,
      recoveries: this.store.taskRecord(taskId)?.recoveries ?? [],
    };
  }
  recover(
    caller: string,
    taskId: string,
    raw: RecoveryInput,
    validateCaller?: () => void,
    source: 'explicit' | 'automatic' = 'explicit',
  ): Promise<TaskRecoveryAttempt> {
    const input = recoveryInputSchema.parse(raw);
    this.tasks.controlSession(caller, taskId);
    const existing = this.store.taskRecord(taskId)?.recoveries?.find((r) => r.key === input.key);
    if (existing) {
      if (
        existing.failureId !== input.failureId ||
        existing.action !== input.action ||
        (existing.requestDigest &&
          existing.requestDigest !==
            createHash('sha256').update(JSON.stringify(input)).digest('hex'))
      )
        throw Error('恢复请求 key 已用于不同操作。');
      return Promise.resolve(existing);
    }
    const key = `${taskId}:${input.key}`;
    const previous = this.jobs.get(key);
    if (previous) return previous;
    if ([...this.jobs.keys()].some((k) => k.startsWith(`${taskId}:`)))
      throw Error('此任务已有恢复请求正在处理，请等待结果。');
    const work = this.perform(caller, taskId, input, validateCaller, source).finally(() =>
      this.jobs.delete(key),
    );
    this.jobs.set(key, work);
    return work;
  }
  private async perform(
    caller: string,
    taskId: string,
    input: RecoveryInput,
    validateCaller?: () => void,
    source: 'explicit' | 'automatic' = 'explicit',
  ) {
    const intention = {
      state: this.store.taskRecord(taskId)?.state,
      stopped: this.tasks.controlSession(caller, taskId).stopped,
    };
    const check = () => {
      validateCaller?.();
      const s = this.tasks.controlSession(caller, taskId),
        t = this.store.taskRecord(taskId)!;
      const actor = this.store.get(caller)!;
      if (
        (s.stopped && (caller !== s.id || source === 'automatic' || !intention.stopped)) ||
        (t.state === 'paused' &&
          (intention.state !== 'paused' || caller !== s.id || source === 'automatic'))
      )
        throw Error('子任务已停止或暂停，未恢复工作。');
      if (
        this.stopping() ||
        ['closed', 'detached'].includes(s.status) ||
        ['cancelled', 'provisioning'].includes(t.state) ||
        (caller !== s.id &&
          (actor.stopped ||
            ['closed', 'detached'].includes(actor.status) ||
            this.tasks.forSession(caller)?.state === 'paused'))
      )
        throw Error('会话已停止、关闭、取消或绑定已变化，未恢复工作。');
      let ancestor = t.parentId && this.store.taskRecord(t.parentId);
      while (ancestor) {
        const parent = ancestor.sessionId && this.store.get(ancestor.sessionId);
        if (
          ['paused', 'cancelled'].includes(ancestor.state) ||
          (parent && (parent.stopped || parent.status === 'closed'))
        )
          throw Error('父任务已明确停止或关闭，未恢复工作。');
        ancestor = ancestor.parentId && this.store.taskRecord(ancestor.parentId);
      }
      if (
        s.currentStageId !== input.expectedStageId ||
        (s.settingsRevision ?? 0) !== input.expectedRevision ||
        t.failure?.id !== input.failureId ||
        t.failure?.stageId !== s.currentStageId
      )
        throw Error('失败或执行配置已更新，请重新诊断。');
      if (this.active(s.id)) throw Error('任务仍在执行，未建立重复恢复轮次。');
      return { s, t };
    };
    const initial = check(),
      failure = initial.t.failure!;
    if (
      caller !== initial.s.id &&
      initial.t.goalStalls &&
      initial.t.goalStalls.epoch === this.tasks.userWorkEpoch(taskId) &&
      initial.t.goalStalls.count > 2
    )
      throw Error('该子目标多次自动接续仍无进展，需要明确新的用户要求或处理决定。');
    const budget =
      input.action === 'retry' && failure.kind === 'transient'
        ? (this.options.transientRetries ?? 3)
        : (this.options.maxRepairs ?? 2);
    if (
      (source === 'automatic' || caller !== initial.s.id) &&
      (initial.t.recoveries?.filter(
        (r) =>
          r.episodeId === failure.episodeId &&
          (source === 'automatic'
            ? r.source === 'automatic'
            : r.source !== 'automatic' && r.actor !== initial.s.id),
      ).length ?? 0) >= budget
    )
      throw Error('本次故障的恢复预算已用完，请明确处理原因后再继续。');
    if (input.action === 'default-model' && initial.s.settings && !initial.s.modelFallback)
      throw Error('显式指定的模型不能自动替换，请明确选择新的可用模型。');
    if (input.action === 'default-model' && failure.kind !== 'model')
      throw Error('此故障不属于模型配置问题。');
    if (failure.kind === 'auth' && input.action !== 'reconcile')
      throw Error('需要先修正登录或授权并提供已处理说明，不能自动切换账号。');
    if (failure.effects === 'unknown' && input.action !== 'reconcile')
      throw Error('上轮操作结果可能已生效，请先核对已有结果再继续。');
    let next: AgentSettings | undefined;
    if (input.action === 'default-model' || input.action === 'model') {
      const diagnosis = await this.diagnose(caller, taskId);
      check();
      if (diagnosis.catalogError) throw Error(diagnosis.catalogError);
      next =
        input.action === 'default-model'
          ? defaultModelSettings(diagnosis.models, diagnosis.effective)
          : (() => {
              const model = diagnosis.models.find((m) => m.id === input.model);
              if (!model) throw Error('请选择当前 Agent 目录中的可用模型。');
              return resolveAgentSettings(
                {
                  model: model.id,
                  ...(model.provider ? { provider: model.provider } : {}),
                  ...(model.defaultEffort
                    ? { effort: model.defaultEffort }
                    : model.efforts.length
                      ? { effort: model.efforts[0]!.id }
                      : {}),
                },
                diagnosis.models,
              );
            })();
      if (
        (caller !== initial.s.id || source === 'automatic') &&
        next.provider &&
        diagnosis.effective.provider &&
        next.provider !== diagnosis.effective.provider
      )
        throw Error('切换模型 Provider 需要用户明确选择，未自动恢复。');
    } else {
      if (input.action === 'reconcile' && !input.text?.trim())
        throw Error('请提供已核对的执行结果和恢复位置，再继续任务。');
      if (failure.kind === 'model' && initial.s.settings) {
        // The composer has already saved the user's model and effort. Check
        // the live catalog without replacing those settings or bumping revision.
        const models = await this.settings.draftModels(initial.s.agent, initial.s.workspace);
        check();
        resolveAgentSettings(initial.s.settings, models);
      } else if (failure.kind === 'model' && taskExecutionKey(initial.s) === failure.executionKey) {
        const diagnosis = await this.diagnose(caller, taskId);
        check();
        if (
          !diagnosis.effective.model ||
          !diagnosis.models.some(
            (m) =>
              m.id === diagnosis.effective.model &&
              (!diagnosis.effective.provider ||
                !m.provider ||
                m.provider === diagnosis.effective.provider),
          )
        )
          throw Error('模型配置未修正，未建立重复执行轮次。');
        const model = diagnosis.models.find((m) => m.id === diagnosis.effective.model)!;
        next = {
          model: model.id,
          ...(model.provider ? { provider: model.provider } : {}),
          ...(model.defaultEffort ? { effort: model.defaultEffort } : {}),
        };
      }
    }
    await this.agents[initial.s.agent].release?.(initial.s.id);
    check();
    const { s, t } = check();
    const record: TaskRecoveryAttempt = {
      id: randomUUID(),
      key: input.key,
      failureId: input.failureId,
      episodeId: failure.episodeId,
      requestDigest: createHash('sha256').update(JSON.stringify(input)).digest('hex'),
      action: input.action,
      state: 'queued',
      actor: source === 'automatic' ? 'framework' : caller,
      source,
      message: '配置已核对，恢复请求已登记；等待原生执行结果。',
      at: Date.now(),
    };
    this.store.atomic(() => {
      if (next) {
        s.settings = next;
        s.settingsRevision = (s.settingsRevision ?? 0) + 1;
        if (input.action === 'default-model')
          s.modelFallback = { from: failure.model ?? 'unknown', model: next.model, at: Date.now() };
        else delete s.modelFallback;
        this.store.save(s);
        this.settings.invalidate(s.id);
      }
      t.recoveries = [...(t.recoveries ?? []), record];
      this.store.saveTask(t);
      this.tasks.resume(t.id, {
        selfOnly: true,
        recoveryId: record.id,
        recoveryCallerId: caller,
        automatic: source === 'automatic' || caller !== s.id,
        text: `任务恢复：${t.title}\n原冻结目标：${t.objective}\n验收条件：${t.criteria}\n错误原因：${failure.message}\n${input.text ?? ''}\n${(t.diagnosticInputs ?? []).map((i) => i.text).join('\n')}\n先核对已有状态，按原任务范围继续，不重复未知副作用。`,
      });
      this.store.event(s.id, 'task_recovery', JSON.stringify(record));
    });
    this.tasks.refreshAndSchedule(t);
    return record;
  }
  private automaticFailures = new Set<string>();
  retryingIds() {
    return [...this.automaticFailures];
  }
  retrying(failureId: string) {
    return this.automaticFailures.has(failureId);
  }
  async automatic(taskId: string) {
    const t = this.store.taskRecord(taskId),
      s = t?.sessionId && this.store.get(t.sessionId);
    if (
      !t?.failure ||
      !s ||
      this.stopping() ||
      s.stopped ||
      t.state !== 'blocked' ||
      s.status !== 'error'
    )
      return;
    const f = t.failure;
    if (this.automaticFailures.has(f.id)) return;
    this.automaticFailures.add(f.id);
    try {
      let action: 'default-model' | 'retry';
      if (
        f.kind === 'model' &&
        f.effects === 'none' &&
        !s.settings &&
        !t.recoveries?.some((r) => r.failureId === f.id)
      )
        action = 'default-model';
      else if (
        f.kind === 'transient' &&
        f.effects === 'none' &&
        f.phase === 'preflight' &&
        f.attempts + (f.nativeRetries ?? 0) <= (this.options.transientRetries ?? 3)
      ) {
        action = 'retry';
        const delay = Math.min(
          30000,
          (this.options.transientDelayMs ?? 1000) * 2 ** (f.attempts - 1),
        );
        if (delay)
          await new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
              this.shutdown.signal.removeEventListener('abort', stop);
              resolve();
            }, delay);
            const stop = () => {
              clearTimeout(timer);
              resolve();
            };
            this.shutdown.signal.addEventListener('abort', stop, { once: true });
          });
      } else return;
      if (this.stopping() || this.shutdown.signal.aborted) return;
      try {
        await this.recover(
          s.id,
          t.id,
          {
            failureId: f.id,
            key: `auto:${f.id}:${f.attempts}`,
            expectedStageId: s.currentStageId!,
            expectedRevision: s.settingsRevision ?? 0,
            action,
          },
          undefined,
          'automatic',
        );
      } catch (error) {
        if (!this.stopping() && !this.shutdown.signal.aborted)
          this.store.event(
            s.id,
            'task_recovery_unavailable',
            error instanceof Error ? error.message : '自动恢复不可用',
          );
      }
    } finally {
      this.automaticFailures.delete(f.id);
    }
  }
  async close() {
    this.shutdown.abort();
    await Promise.allSettled(this.jobs.values());
  }
}
