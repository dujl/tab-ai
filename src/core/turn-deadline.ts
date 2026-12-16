import { randomUUID, createHash } from 'node:crypto';
import type { AgentUsage, ToolActivity } from './types.js';

export function timeSpan(ms: number) {
  return ms >= 60000 && ms % 60000 === 0 ? `${ms / 60000} 分钟` : `${Math.ceil(ms / 1000)} 秒`;
}

export class TurnTimeoutError extends Error {
  constructor(
    readonly kind: 'idle' | 'total',
    readonly limitMs: number,
    readonly elapsedMs: number,
    readonly lastActivityAt: number,
    readonly evidence: string,
  ) {
    const duration = timeSpan(limitMs);
    super(
      kind === 'idle'
        ? `本轮连续 ${duration} 未收到 Agent 活动，已中断等待。最后记录为${evidence}。历史与成果已保留，远端命令可能仍在执行，请先核对结果，不会自动重跑。`
        : `本轮达到总时长上限（${duration}），已中断执行。此上限包含工具执行和等待审批。已保存的历史与成果保留，请核对未完成操作后继续，不会自动重跑。`,
    );
  }
}

export interface TurnWarning {
  id: string;
  lastActivityAt: number;
  evidence: string;
  deadlineAt: number;
  extendUntil?: number;
  extended: boolean;
  processAlive?: boolean;
}

// One warning per quiet interval. Observing a warning or granting more time
// must never move the last native activity timestamp or the total deadline.
export class TurnDeadline {
  private readonly startedAt = Date.now();
  private lastActivityAt = this.startedAt;
  private evidence = '发起请求，尚未收到原生响应';
  private idleTimer?: ReturnType<typeof setTimeout>;
  private warningTimer?: ReturnType<typeof setTimeout>;
  private totalTimer?: ReturnType<typeof setTimeout>;
  private warning?: TurnWarning;
  private waiting = 0;
  private closed = false;
  private readonly abort = () => this.close();
  private tools = new Map<string, { signature: string; open: boolean }>();
  private usageSignature?: string;
  private nativeId?: string;
  processAlive?: () => boolean;

  constructor(
    private readonly signal: AbortSignal,
    private readonly idleMs: number,
    private readonly totalMs: number,
    private readonly onTimeout: (error: TurnTimeoutError) => void,
    private readonly monitor?: { unconfirmedMs?: number; warn(value: TurnWarning): void },
  ) {
    if (signal.aborted) {
      this.closed = true;
      return;
    }
    signal.addEventListener('abort', this.abort, { once: true });
    this.totalTimer = setTimeout(() => this.expire('total', totalMs), totalMs);
    this.activity(this.evidence);
  }

  get alert() {
    return this.warning;
  }
  private describe() {
    let open = 0;
    for (const t of this.tools.values()) if (t.open) open++;
    return this.evidence + (open ? `，另有 ${open} 个工具尚未返回结果` : '');
  }
  private clearIdle() {
    clearTimeout(this.idleTimer);
    clearTimeout(this.warningTimer);
    this.warning = undefined;
  }
  activity(evidence = 'Agent 输出更新'): void {
    if (this.closed) return;
    this.lastActivityAt = Date.now();
    this.evidence = evidence;
    this.clearIdle();
    if (this.waiting) return;
    const limit = this.monitor
      ? Math.min(this.idleMs, this.monitor.unconfirmedMs ?? 300000)
      : this.idleMs;
    this.idleTimer = setTimeout(() => this.expire('idle', limit), limit);
    const totalAt = this.startedAt + this.totalMs;
    const deadlineAt = Math.min(this.lastActivityAt + limit, totalAt);
    const remaining = deadlineAt - this.lastActivityAt;
    if (!this.monitor || remaining < 3000) return;
    this.warningTimer = setTimeout(
      () => {
        if (this.closed || this.waiting || Date.now() >= deadlineAt) return;
        const until = Math.min(this.lastActivityAt + this.idleMs, totalAt);
        this.warning = {
          id: randomUUID(),
          lastActivityAt: this.lastActivityAt,
          evidence: this.describe(),
          processAlive: this.processAlive?.(),
          deadlineAt,
          extended: false,
          ...(until > deadlineAt ? { extendUntil: until } : {}),
        };
        this.monitor?.warn(this.warning);
      },
      Math.min(60000, Math.floor(remaining / 3)),
    );
  }

  native(id: string) {
    if (this.nativeId === id) return;
    this.nativeId = id;
    this.activity('原生会话已连接');
  }

  usage(value: AgentUsage) {
    // Sample IDs and polling timestamps can change even when token counts do not.
    const { contextTokens, total, last } = value;
    if (contextTokens == null && !total && !last) return;
    const signature = JSON.stringify([contextTokens, total, last]);
    if (signature === this.usageSignature) return;
    this.usageSignature = signature;
    this.activity('用量更新');
  }

  tool(event: ToolActivity) {
    const signature =
      event.status +
      ':' +
      createHash('sha256')
        .update(event.output ?? '')
        .digest('hex');
    if (this.tools.get(event.id)?.signature === signature) return;
    this.tools.set(event.id, {
      signature,
      open: ['running', 'waiting', 'waiting_answer', 'unknown'].includes(event.status),
    });
    this.activity(
      event.status === 'completed'
        ? '工具已完成'
        : event.status === 'failed'
          ? '工具执行失败'
          : '工具状态或输出更新',
    );
  }

  extend(id: string) {
    const w = this.warning;
    if (!w || w.id !== id || !w.extendUntil || Date.now() >= w.deadlineAt) return false;
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(
      () => this.expire('idle', this.idleMs),
      this.lastActivityAt + this.idleMs - Date.now(),
    );
    this.warning = { ...w, deadlineAt: w.extendUntil, extendUntil: undefined, extended: true };
    return true;
  }

  waitForInput(): () => void {
    if (this.closed) return () => {};
    this.waiting++;
    this.clearIdle();
    let resumed = false;
    return () => {
      if (resumed) return;
      resumed = true;
      this.waiting--;
      this.activity('用户交互结束，等待 Agent 响应');
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearIdle();
    clearTimeout(this.totalTimer);
    this.signal.removeEventListener('abort', this.abort);
  }

  private expire(kind: 'idle' | 'total', limitMs: number): void {
    if (this.closed) return;
    this.close();
    this.onTimeout(
      new TurnTimeoutError(
        kind,
        limitMs,
        Date.now() - this.startedAt,
        this.lastActivityAt,
        this.describe(),
      ),
    );
  }
}
