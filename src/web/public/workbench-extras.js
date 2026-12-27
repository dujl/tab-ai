function workspaceKey(value) {
  const path = value?.trim().replaceAll('\\', '/').replace(/\/+$/, '');
  return path || (value?.trim() ? '/' : '');
}

export function hasWorkspaceWriter(state, workspace) {
  const resolve = (dir) =>
    workspaceKey(state.continuity?.workspaces?.[dir] || state.workspacePaths?.[dir] || dir);
  const target = resolve(workspace);
  return (
    !!target &&
    state.sessions.some((session) => {
      const path = resolve(session.workspace);
      if (!path || session.executionPolicy?.boundary === 'read-only') return false;
      if (session.status !== 'running' && !state.workspaceConflicts?.[session.id]) return false;
      return (
        target === '/' ||
        path === '/' ||
        (target + '/').startsWith(path + '/') ||
        (path + '/').startsWith(target + '/')
      );
    })
  );
}

export function detectWorkspaceConflicts(sessions, server = {}) {
  const counts = new Map();
  for (const session of sessions) {
    if (session.status !== 'running' || session.executionPolicy?.boundary === 'read-only') continue;
    const key = workspaceKey(session.workspace);
    if (key) counts.set(key, (counts.get(key) || 0) + 1);
  }
  // Server groups also cover aliases, symlinks and nested workspaces.
  for (const session of sessions) {
    const conflict = server[session.id];
    if (conflict) counts.set(workspaceKey(session.workspace), conflict.count);
  }
  return new Map([...counts].filter(([, count]) => count >= 2));
}

// Keep the caller's tree order (including pinned roots and descendant activity).
export function groupNodesByWorkspace(nodes) {
  const groups = new Map();
  function busy(n) {
    return (
      ['attention', 'active', 'running'].includes(n.displayState) ||
      ['running', 'waiting'].includes(n.session?.status) ||
      n.task?.state === 'running' ||
      n.children?.some(busy)
    );
  }
  for (const node of nodes) {
    const workspace = workspaceKey(node.session?.workspace || node.task?.workspace) || '未指定目录';
    if (!groups.has(workspace)) groups.set(workspace, { workspace, nodes: [] });
    groups.get(workspace).nodes.push(node);
  }
  const result = [...groups.values()];
  const priority = new Set(result.filter((group) => group.nodes.some(busy)));
  return result.sort((a, b) => Number(priority.has(b)) - Number(priority.has(a)));
}

/** @param {{ storage?: Pick<Storage, 'getItem' | 'setItem'>, key?: string, maxEntries?: number, maxLength?: number }} [options] */
export function createDraftStore({
  storage,
  key = 'tab-ai-drafts-v1',
  maxEntries = 50,
  maxLength = 16_000,
} = {}) {
  let entries = new Map(),
    serialized;
  function load() {
    if (!storage) return;
    try {
      const raw = storage.getItem(key) || '[]';
      if (raw === serialized) return;
      const saved = JSON.parse(raw);
      serialized = raw;
      if (Array.isArray(saved))
        entries = new Map(
          saved
            .filter(
              (pair) =>
                Array.isArray(pair) && typeof pair[0] === 'string' && typeof pair[1] === 'string',
            )
            .slice(-maxEntries)
            .map(([id, text]) => [id, text.slice(0, maxLength)]),
        );
    } catch {}
  }
  function persist() {
    try {
      if (!storage) return;
      serialized = JSON.stringify([...entries]);
      storage.setItem(key, serialized);
    } catch {
      // Keep unsaved changes available for the rest of this page.
      storage = undefined;
    }
  }
  function set(id, text) {
    if (!id) return;
    load();
    const removed = entries.delete(id);
    if (text) entries.set(id, text.slice(0, maxLength));
    while (entries.size > Math.max(0, maxEntries)) entries.delete(entries.keys().next().value);
    if (removed || text) persist();
  }
  return {
    get(id) {
      load();
      const value = entries.get(id) || '';
      if (value && entries.size > 1) {
        entries.delete(id);
        entries.set(id, value);
        persist();
      }
      return value;
    },
    set,
    clear(id) {
      set(id, '');
    },
    prune(activeSessionIds) {
      load();
      const active = new Set(activeSessionIds);
      const before = entries.size;
      for (const id of entries.keys()) if (!active.has(id)) entries.delete(id);
      if (before !== entries.size) persist();
    },
  };
}

export function shiftSelectRange(orderedKeys, anchorKey, targetKey) {
  const a = orderedKeys.indexOf(anchorKey),
    b = orderedKeys.indexOf(targetKey);
  if (b < 0) return [];
  if (a < 0) return [targetKey];
  return orderedKeys.slice(Math.min(a, b), Math.max(a, b) + 1);
}

export function formatElapsed(startedAt, now = Date.now()) {
  const seconds = Math.max(0, Math.floor((now - startedAt) / 1000));
  if (seconds < 60) return seconds + 's';
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return minutes + 'm';
  return Math.floor(minutes / 60) + 'h' + (minutes % 60 ? ' ' + (minutes % 60) + 'm' : '');
}

export function collectLiveOpsSessions(state) {
  const started = (session) => session.activeRun?.startedAt ?? session.updatedAt ?? Infinity;
  const sessions = (state.sessions || [])
    .filter((s) => s.status === 'running' || s.status === 'waiting')
    .sort(
      (a, b) =>
        Number(b.status === 'waiting') - Number(a.status === 'waiting') || started(a) - started(b),
    );
  return {
    sessions,
    active: state.concurrency?.active ?? sessions.length,
    limit: state.concurrency?.limit || 0,
    waitingCount: sessions.filter((s) => s.status === 'waiting').length,
    conflictCount: sessions.filter((s) => state.workspaceConflicts?.[s.id]).length,
  };
}
