import { isDeepStrictEqual } from 'node:util';
import type { AgentKind, Session } from './types.js';

const legacyFields = [
  ['codex', 'developerInstructions', 'codexDeveloperInstructions'],
  ['codex', 'taskTools', 'codexTaskTools'],
  ['traecli', 'developerInstructions', 'traecliDeveloperInstructions'],
  ['traecli', 'taskTools', 'traecliTaskTools'],
] as const;

export function getAdapterState<T>(session: Session, agent: AgentKind, key: string): T | undefined {
  const state = session.adapterState?.[agent];
  if (state && Object.hasOwn(state, key)) return state[key] as T;
  const field = legacyFields.find(([id, name]) => id === agent && name === key)?.[2];
  return field ? (session[field] as T | undefined) : undefined;
}

export function setAdapterState(
  session: Session,
  agent: AgentKind,
  key: string,
  value: unknown,
): void {
  if (value === undefined) return clearAdapterState(session, agent, key);
  session.adapterState = {
    ...session.adapterState,
    [agent]: { ...session.adapterState?.[agent], [key]: value },
  };
  for (const [id, name, field] of legacyFields)
    if (id === agent && name === key) delete session[field];
}

export function clearAdapterState(session: Session, agent: AgentKind, key?: string): void {
  for (const [id, name, field] of legacyFields)
    if (id === agent && (key === undefined || name === key)) delete session[field];
  if (!session.adapterState || !Object.hasOwn(session.adapterState, agent)) return;
  const next = { ...session.adapterState };
  if (key !== undefined) {
    const state = { ...next[agent] };
    delete state[key];
    next[agent] = state;
  }
  if (key === undefined || !Object.keys(next[agent]!).length) delete next[agent];
  if (Object.keys(next).length) session.adapterState = next;
  else delete session.adapterState;
}

// Existing adapter and Store callers access these properties directly. Keep
// them out of JSON, object spreads and structured clones after migration.
export function exposeLegacyAdapterFields(session: Session): Session {
  if (!session.adapterState) return session;
  for (const [agent, key, field] of legacyFields) {
    if (session.adapterState[agent]?.[key] === undefined) continue;
    Object.defineProperty(session, field, {
      configurable: true,
      enumerable: false,
      get() {
        return session.adapterState?.[agent]?.[key];
      },
      set(value) {
        setAdapterState(session, agent, key, value);
        exposeLegacyAdapterFields(session);
      },
    });
  }
  return session;
}

export function clearAllAdapterState(session: Session): void {
  delete session.adapterState;
  for (const [, , field] of legacyFields) delete session[field];
}

// A long-running native turn can hold a stale Session across several saves.
// Apply only its changed keys to the latest row, including explicit deletions.
export function mergeAdapterState(
  session: Session,
  current: Session,
  baseline: Session['adapterState'],
): void {
  if (!baseline && !current.adapterState) return;
  const local = session.adapterState;
  const agents = new Set([...Object.keys(baseline ?? {}), ...Object.keys(local ?? {})]);
  for (const agent of agents) {
    const before = baseline?.[agent],
      after = local?.[agent];
    for (const key of new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})])) {
      const previous = before && Object.hasOwn(before, key) ? before[key] : undefined;
      const value = after && Object.hasOwn(after, key) ? after[key] : undefined;
      if (!isDeepStrictEqual(previous, value))
        setAdapterState(current, agent as AgentKind, key, value);
    }
  }
  if (current.adapterState) session.adapterState = current.adapterState;
  else delete session.adapterState;
  exposeLegacyAdapterFields(session);
}
