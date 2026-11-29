export class TurnTimeoutError extends Error {
  constructor(
    readonly kind: 'idle' | 'total',
    readonly limitMs: number,
    readonly elapsedMs: number,
    readonly lastActivityAt: number,
  ) {
    const duration =
      limitMs >= 60_000
        ? `${Math.round(limitMs / 60_000)} 分钟`
        : `${Math.ceil(limitMs / 1000)} 秒`;
    super(
      kind === 'idle'
        ? `本轮连续 ${duration} 未收到 Agent 活动，已中断等待。已保存的历史与成果保留；正在执行的工具结果可能未确认，请先核对再继续，不会自动重跑。`
        : `本轮达到总时长上限（${duration}），已中断执行；此上限包含工具执行和等待审批。已保存的历史与成果保留，请核对未完成操作后继续，不会自动重跑。`,
    );
  }
}

// Only native activity renews the idle deadline. Polling the dashboard or an IM
// card must not keep a stalled run alive. Human input has its own timeout.
export class TurnDeadline {
  private readonly startedAt = Date.now();
  private lastActivityAt = this.startedAt;
  private idleTimer?: ReturnType<typeof setTimeout>;
  private totalTimer?: ReturnType<typeof setTimeout>;
  private waiting = 0;
  private closed = false;
  private readonly abort = () => this.close();

  constructor(
    private readonly signal: AbortSignal,
    private readonly idleMs: number,
    totalMs: number,
    private readonly onTimeout: (error: TurnTimeoutError) => void,
  ) {
    if (signal.aborted) {
      this.closed = true;
      return;
    }
    signal.addEventListener('abort', this.abort, { once: true });
    this.totalTimer = setTimeout(() => this.expire('total', totalMs), totalMs);
    this.activity();
  }

  activity(): void {
    if (this.closed) return;
    this.lastActivityAt = Date.now();
    clearTimeout(this.idleTimer);
    if (!this.waiting)
      this.idleTimer = setTimeout(() => this.expire('idle', this.idleMs), this.idleMs);
  }

  waitForInput(): () => void {
    if (this.closed) return () => {};
    this.waiting++;
    clearTimeout(this.idleTimer);
    let resumed = false;
    return () => {
      if (resumed) return;
      resumed = true;
      this.waiting--;
      this.activity();
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    clearTimeout(this.idleTimer);
    clearTimeout(this.totalTimer);
    this.signal.removeEventListener('abort', this.abort);
  }

  private expire(kind: 'idle' | 'total', limitMs: number): void {
    if (this.closed) return;
    this.close();
    this.onTimeout(
      new TurnTimeoutError(kind, limitMs, Date.now() - this.startedAt, this.lastActivityAt),
    );
  }
}
