import type { LiveStreamDelta } from '../types.js';
import type { ManagerEventBus } from './event-bus.js';

export interface LiveStreamSnapshot {
  sessionId: string;
  runId: string;
  seq: number;
  text: string;
  reasoning: string;
  updatedAt: number;
}

interface StreamBuffer {
  value: string;
  pending: string;
  itemId?: string;
  snapshots: Map<string, string>;
}

function emptyBuffer(): StreamBuffer {
  return { value: '', pending: '', snapshots: new Map() };
}

interface RunState {
  sessionId: string;
  runId: string;
  seq: number;
  updatedAt: number;
  text: StreamBuffer;
  reasoning: StreamBuffer;
  timer?: NodeJS.Timeout;
}

function newItem(value: string, text: string): string {
  return value && !value.endsWith('\n\n') ? '\n\n' + text : text;
}

function appendedText(buffer: StreamBuffer, chunk: LiveStreamDelta, remaining: number): string {
  const { delta, snapshot, itemId } = chunk;
  if (typeof delta === 'string' && delta.length)
    return buffer.itemId === itemId ? delta : newItem(buffer.value, delta);
  if (typeof snapshot !== 'string' || !snapshot.length) return '';

  const key = itemId ?? '';
  const previous = buffer.snapshots.get(key);
  // The preview is append-only. Ignore rollbacks until the part grows again.
  if (previous && previous.length >= snapshot.length) return '';
  let append: string;
  if (!previous) append = newItem(buffer.value, snapshot);
  else if (snapshot.startsWith(previous)) append = snapshot.slice(previous.length);
  else {
    let common = 0;
    while (common < previous.length && snapshot[common] === previous[common]) common++;
    append = snapshot.slice(common || previous.length);
  }
  // Once full, no more diffs are needed. Never retain an oversized native snapshot.
  if (append.length < remaining) buffer.snapshots.set(key, snapshot);
  return append;
}

export class LiveStreamStore {
  private readonly runs = new Map<string, RunState>();
  private readonly throttleMs: number;
  private readonly limits: Record<LiveStreamDelta['kind'], number>;

  constructor(
    private readonly bus: Pick<ManagerEventBus, 'emit'>,
    options: { throttleMs?: number; maxTextChars?: number; maxReasoningChars?: number } = {},
  ) {
    this.throttleMs = options.throttleMs ?? 50;
    this.limits = {
      text: options.maxTextChars ?? 128_000,
      reasoning: options.maxReasoningChars ?? 32_000,
    };
  }

  startRun(sessionId: string, runId: string): void {
    clearTimeout(this.runs.get(sessionId)?.timer);
    this.runs.set(sessionId, {
      sessionId,
      runId,
      seq: 0,
      updatedAt: Date.now(),
      text: emptyBuffer(),
      reasoning: emptyBuffer(),
    });
  }

  push(sessionId: string, runId: string, chunk: LiveStreamDelta): void {
    const state = this.runs.get(sessionId);
    if (!state || state.runId !== runId) return;
    const buffer = state[chunk.kind];
    const remaining = this.limits[chunk.kind] - buffer.value.length;
    if (remaining <= 0) return;
    let append = appendedText(buffer, chunk, remaining);
    if (!append) return;
    // Copy a clipped prefix so a substring cannot retain the entire oversized input.
    if (append.length > remaining)
      append = Buffer.from(append.slice(0, remaining), 'utf16le').toString('utf16le');
    buffer.itemId = chunk.itemId;
    buffer.value += append;
    buffer.pending += append;
    state.updatedAt = Date.now();
    if (this.throttleMs === 0) this.flush(state);
    else state.timer ??= setTimeout(() => this.flush(state), this.throttleMs).unref();
  }

  private flush(state: RunState): void {
    clearTimeout(state.timer);
    state.timer = undefined;
    for (const kind of ['reasoning', 'text'] as const) {
      const delta = state[kind].pending;
      if (!delta) continue;
      state[kind].pending = '';
      this.bus.emit({
        type: 'stream_delta',
        sessionId: state.sessionId,
        runId: state.runId,
        seq: ++state.seq,
        kind,
        delta,
      });
    }
  }

  clearText(sessionId: string, runId: string): void {
    const state = this.runs.get(sessionId);
    if (!state || state.runId !== runId || (!state.text.value && !state.reasoning.value)) return;
    clearTimeout(state.timer);
    state.timer = undefined;
    state.text = emptyBuffer();
    state.reasoning = emptyBuffer();
    state.updatedAt = Date.now();
    this.bus.emit({ type: 'stream_delta', sessionId, runId, seq: ++state.seq, kind: 'clear' });
  }

  endRun(sessionId: string, runId: string): void {
    const state = this.runs.get(sessionId);
    if (!state || state.runId !== runId) return;
    clearTimeout(state.timer);
    this.runs.delete(sessionId);
    if (state.seq > 0)
      this.bus.emit({ type: 'stream_delta', sessionId, runId, seq: ++state.seq, kind: 'end' });
  }

  snapshot(sessionId: string): LiveStreamSnapshot | undefined {
    const state = this.runs.get(sessionId);
    if (!state) return;
    // A joining client can discard all SSE frames through the returned sequence.
    this.flush(state);
    if (!state.seq) return;
    const { runId, seq, text, reasoning, updatedAt } = state;
    return { sessionId, runId, seq, text: text.value, reasoning: reasoning.value, updatedAt };
  }

  close(): void {
    for (const state of this.runs.values()) clearTimeout(state.timer);
    this.runs.clear();
  }
}
