import { randomUUID } from 'node:crypto';
import type { Channel, Incoming, Session, ToolActivity, ToolRunView } from './types.js';
import type { Store } from './store.js';
import { sanitizeToolActivity, toolSummary } from './tool-privacy.js';

export const toolStatus: Record<ToolActivity['status'], string> = {
  running: '执行中',
  waiting: '待审批',
  waiting_answer: '待回答',
  blocked: '未执行',
  completed: '已完成',
  failed: '失败',
  interrupted: '已中断',
  unknown: '结果未上报',
};
export const isPendingTool = (tool: ToolActivity) =>
  ['running', 'waiting', 'waiting_answer'].includes(tool.status);
export const toolTiming = (tool: ToolActivity) =>
  [
    ...(tool.durationMs === undefined
      ? []
      : [
          tool.durationMs < 1000
            ? `${Math.round(tool.durationMs)} ms`
            : `${(tool.durationMs / 1000).toFixed(1)} 秒`,
        ]),
    ...(tool.exitCode === undefined ? [] : [`退出码 ${tool.exitCode}`]),
  ].join(' · ');
const clip = (text: string, max = 8000) =>
  text.length > max ? text.slice(0, max) + '\n…内容已截断' : text;
export class ToolProgress {
  get runId(): string {
    return this.view.id;
  }
  private view: ToolRunView;
  private entries = new Map<string, ToolActivity>();
  private eventIds = new Map<string, number>();
  private seen = new Set<string>();
  private timer?: ReturnType<typeof setTimeout>;
  private flight?: Promise<void>;
  private dirty = false;
  private disabled = false;
  private consecutiveUpdateFailures = 0;
  private messageId?: string;
  private announced = false;
  private finished = false;
  constructor(
    private session: Session,
    private message: Incoming,
    private store: Store,
    private channel: Channel | undefined,
    private fallback: (text: string) => Promise<void>,
    private readonly retryBaseMs = 1000,
  ) {
    this.view = {
      id: randomUUID(),
      agent: session.agent,
      status: 'running',
      tools: [],
      total: 0,
      ...(message.route.platform === 'lark' && message.direct !== true
        ? { summaryOnly: true }
        : {}),
    };
  }
  record(event: ToolActivity): void {
    if (this.finished || !event.id || !event.name) return;
    const prior = this.entries.get(event.id);
    if (prior && !isPendingTool(prior) && isPendingTool(event)) return;
    const next = sanitizeToolActivity({ ...prior, ...event });
    if (prior && JSON.stringify(prior) === JSON.stringify(next)) return;
    this.seen.add(event.id);
    this.entries.set(event.id, next);
    if (this.entries.size > 200) this.entries.delete(this.entries.keys().next().value!);
    const payload = JSON.stringify({ runId: this.view.id, ...next });
    const id = this.eventIds.get(event.id);
    if (id === undefined)
      this.eventIds.set(event.id, this.store.event(this.session.id, 'tool', payload).id);
    else this.store.updateEvent(id, payload);
    this.dirty = true;
    if (!this.timer && !this.disabled) this.schedule(this.announced ? 1000 : 0);
  }
  private schedule(delay: number): void {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      void this.flush();
    }, delay);
  }
  private snapshot(): ToolRunView {
    return {
      ...this.view,
      total: this.seen.size,
      tools: [...this.entries.values()].map((t) =>
        this.view.summaryOnly ? toolSummary(t) : { ...t },
      ),
    };
  }
  async flush(): Promise<void> {
    if (this.flight) {
      await this.flight;
      if (this.timer && this.consecutiveUpdateFailures && !this.finished) return;
      return this.flush();
    }
    if (!this.dirty || this.disabled) return;
    clearTimeout(this.timer);
    this.timer = undefined;
    this.dirty = false;
    const snapshot = this.snapshot();
    const job = (async () => {
      try {
        if (this.channel?.sendToolProgress && this.channel.updateToolProgress) {
          if (this.messageId) {
            await this.channel.updateToolProgress(this.messageId, snapshot);
            this.consecutiveUpdateFailures = 0;
          } else this.messageId = await this.channel.sendToolProgress(this.message, snapshot);
        } else if (!this.announced && this.session.route.platform !== 'local') {
          await this.fallback(
            `【tab-ai 工具进度】\n${snapshot.tools.at(-1)?.name ?? '工具执行中'}\n使用 /tab tools 查看本轮调用和结果。`,
          );
        }
        this.announced = true;
      } catch {
        // Only updates have a stable target. Retrying an uncertain create could duplicate it.
        if (this.messageId && ++this.consecutiveUpdateFailures < 3) {
          if (!this.finished) {
            this.dirty = true;
            this.schedule(this.retryBaseMs * 2 ** (this.consecutiveUpdateFailures - 1));
          }
          return;
        }
        this.disabled = true;
        clearTimeout(this.timer);
        this.timer = undefined;
        this.store.event(
          this.session.id,
          'delivery_error',
          '工具进度卡片投递失败或结果未知；可用 /tab tools 查看。',
        );
      }
    })();
    this.flight = job;
    try {
      await job;
    } finally {
      if (this.flight === job) this.flight = undefined;
    }
  }
  async finish(status: ToolRunView['status']): Promise<void> {
    if (this.finished) return;
    for (const tool of this.entries.values())
      if (isPendingTool(tool))
        this.record({ ...tool, status: status === 'completed' ? 'unknown' : 'interrupted' });
    this.finished = true;
    this.view.status = status;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = undefined;
    }
    if (this.seen.size) {
      this.dirty = true;
      await this.flush();
    }
  }
}

export function recentTools(store: Store, id: string): ToolActivity[] {
  const events = store.events(id, 10000).filter((e) => e.type === 'tool');
  const tools = new Map<string, ToolActivity>();
  let runId = '';
  for (const event of events) {
    try {
      const parsed = JSON.parse(event.text) as ToolActivity & { runId: string };
      if (parsed.runId !== runId) {
        runId = parsed.runId;
        tools.clear();
      }
      tools.set(parsed.id, parsed);
    } catch {
      /* Ignore malformed historical records. */
    }
  }
  return [...tools.values()];
}
export function toolsText(
  store: Store,
  id: string,
  selection?: string,
  summaryOnly = false,
): string {
  const tools = recentTools(store, id).map((tool) =>
    summaryOnly ? toolSummary(tool) : sanitizeToolActivity(tool),
  );
  if (!tools.length) return '当前会话暂无工具调用记录。';
  if (selection) {
    const index = Number(selection) - 1;
    if (!/^\d+$/.test(selection) || !tools[index]) return '工具序号无效，请先用 /tab tools 查看。';
    const t = tools[index]!;
    return `${index + 1}. ${t.name} · ${toolStatus[t.status]}${toolTiming(t) ? ` · ${toolTiming(t)}` : ''}${t.input ? `\n\n调用内容\n${t.input}` : ''}${t.output ? `\n\n执行结果\n${t.output}` : ''}${summaryOnly ? '\n群聊仅显示工具摘要。' : ''}`;
  }
  const start = Math.max(0, tools.length - 20);
  return (
    `最近一轮工具调用：${tools.length} 项${start ? '（列出最后 20 项）' : ''}\n` +
    tools
      .slice(start)
      .map(
        (t, i) =>
          `${start + i + 1}. ${t.name} · ${toolStatus[t.status]}${toolTiming(t) ? ` · ${toolTiming(t)}` : ''}${t.input ? `\n${clip(t.input.replace(/\s+/g, ' '), 120)}` : ''}`,
      )
      .join('\n\n') +
    (summaryOnly ? '\n\n群聊仅显示工具摘要。' : '\n\n/tab tools <序号> 查看调用内容和结果。')
  );
}
