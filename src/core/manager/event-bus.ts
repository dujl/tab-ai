import type { Store } from '../store.js';
export type ManagerStreamEvent =
  | { type: 'state_version'; version: number }
  | {
      type: 'stream_delta';
      sessionId: string;
      runId: string;
      seq: number;
      kind: 'text' | 'reasoning' | 'clear' | 'end';
      delta?: string;
    }
  | { type: 'transcript_event'; sessionId: string; eventId: number; eventType: string }
  | { type: 'interaction_changed'; sessionId: string; requestId?: string }
  | { type: 'channel_state'; channelId: string; state: string };

export class ManagerEventBus {
  private readonly streamListeners = new Set<(event: ManagerStreamEvent) => void>();
  private readonly unsubscribeStore: () => void;

  constructor(private readonly store: Pick<Store, 'onChange' | 'writeRevision'>) {
    this.unsubscribeStore = store.onChange((info) => {
      if (info.kind === 'state') return this.emitStateVersion();
      const { sessionId, eventId, eventType } = info;
      this.emit({ type: 'transcript_event', sessionId, eventId, eventType });
    });
  }
  get size(): number {
    return this.streamListeners.size;
  }
  close(): void {
    this.unsubscribeStore();
  }
  subscribe(listener: (event: ManagerStreamEvent) => void): () => void {
    this.streamListeners.add(listener);
    return () => this.streamListeners.delete(listener);
  }
  streamVersion(): number {
    return this.store.writeRevision;
  }
  emit(event: ManagerStreamEvent): void {
    for (const listener of this.streamListeners) {
      try {
        listener(event);
      } catch {
        // A disconnected dashboard must not interrupt other subscribers.
      }
    }
  }
  emitStateVersion(): void {
    this.emit({ type: 'state_version', version: this.streamVersion() });
  }
}
