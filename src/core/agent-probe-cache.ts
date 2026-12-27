import type { ExecutionCapabilities } from './execution-policy.js';
import type { AgentAdapter, AgentKind, AgentModel, Session } from './types.js';

const DEFAULT_TTL_MS = 5 * 60_000;

interface CacheEntry<T> {
  value: T;
  at: number;
}

export class AgentProbeCache {
  private readonly fnIds = new WeakMap<object, number>();
  private nextFnId = 1;
  private readonly modelsCache = new Map<string, CacheEntry<AgentModel[]>>();
  private readonly modelsInflight = new Map<string, Promise<AgentModel[]>>();
  private readonly capsCache = new Map<string, CacheEntry<ExecutionCapabilities>>();
  private readonly capsInflight = new Map<string, Promise<ExecutionCapabilities>>();
  private readonly modesCache = new Map<string, CacheEntry<string[]>>();
  private readonly modesInflight = new Map<string, Promise<string[]>>();

  constructor(private readonly ttlMs = DEFAULT_TTL_MS) {}

  private fnToken(fn: unknown): number {
    if (typeof fn !== 'function' && (typeof fn !== 'object' || fn === null)) return 0;
    const existing = this.fnIds.get(fn as object);
    if (existing !== undefined) return existing;
    const assigned = this.nextFnId++;
    this.fnIds.set(fn as object, assigned);
    return assigned;
  }

  private key(agent: AgentKind, workspace: string, adapter: AgentAdapter, fn: unknown): string {
    return JSON.stringify([agent, workspace, this.fnToken(adapter), this.fnToken(fn)]);
  }

  private getOrLoad<T>(
    cache: Map<string, CacheEntry<T>>,
    inflight: Map<string, Promise<T>>,
    cacheKey: string,
    loader: () => Promise<T>,
    force = false,
  ): Promise<T> {
    if (!force) {
      const cached = cache.get(cacheKey);
      if (cached && Date.now() - cached.at < this.ttlMs)
        return Promise.resolve(structuredClone(cached.value));
      const pending = inflight.get(cacheKey);
      if (pending) return pending.then((value) => structuredClone(value));
    }
    let started: Promise<T>;
    try {
      started = loader();
    } catch (error) {
      return Promise.reject(error);
    }
    const job = started
      .then((value) => {
        cache.set(cacheKey, { value: structuredClone(value), at: Date.now() });
        return structuredClone(value);
      })
      .finally(() => {
        if (inflight.get(cacheKey) === job) inflight.delete(cacheKey);
      });
    inflight.set(cacheKey, job);
    return job;
  }

  models(
    agent: AgentKind,
    adapter: AgentAdapter,
    session: Session,
    signal: AbortSignal,
    force = false,
  ): Promise<AgentModel[]> {
    if (!adapter.models) return Promise.resolve([]);
    const cacheKey = this.key(agent, session.workspace, adapter, adapter.models);
    return this.getOrLoad(
      this.modelsCache,
      this.modelsInflight,
      cacheKey,
      () => adapter.models!(session, signal),
      force,
    );
  }

  executionCapabilities(
    agent: AgentKind,
    adapter: AgentAdapter,
    session: Session,
    signal: AbortSignal,
    force = false,
  ): Promise<ExecutionCapabilities | undefined> {
    if (!adapter.executionCapabilities) return Promise.resolve(undefined);
    const cacheKey = this.key(agent, session.workspace, adapter, adapter.executionCapabilities);
    return this.getOrLoad(
      this.capsCache,
      this.capsInflight,
      cacheKey,
      () => adapter.executionCapabilities!(session, signal),
      force,
    );
  }

  approvalModes(
    agent: AgentKind,
    adapter: AgentAdapter,
    session: Session,
    signal: AbortSignal,
    force = false,
  ): Promise<string[] | undefined> {
    if (!adapter.approvalModes) return Promise.resolve(undefined);
    const cacheKey = this.key(agent, session.workspace, adapter, adapter.approvalModes);
    return this.getOrLoad(
      this.modesCache,
      this.modesInflight,
      cacheKey,
      () => adapter.approvalModes!(session, signal),
      force,
    );
  }

  invalidate(agent?: AgentKind): void {
    if (!agent) {
      this.modelsCache.clear();
      this.capsCache.clear();
      this.modesCache.clear();
      return;
    }
    const prefix = JSON.stringify([agent]).slice(0, -1) + ',';
    for (const store of [this.modelsCache, this.capsCache, this.modesCache]) {
      for (const k of store.keys()) if (k.startsWith(prefix)) store.delete(k);
    }
  }
}
