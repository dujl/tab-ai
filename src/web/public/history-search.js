// Keep the existing instant catalog search while the server checks older messages.
export function createHistorySearch(api, render) {
  let timer, request, afterSearch;
  const state = {
    hits: new Map(),
    pending: false,
    error: '',
    update(query, composing = false) {
      clearTimeout(timer);
      request?.abort();
      request = undefined;
      afterSearch = undefined;
      state.hits.clear();
      state.error = '';
      state.pending = !!query && !composing;
      if (state.pending) {
        request = new AbortController();
        timer = setTimeout(() => lookup(query, request), 200);
      }
      render();
    },
    whenReady(action) {
      if (state.pending) afterSearch = action;
      else action();
    },
  };
  async function lookup(query, current) {
    const timeout = setTimeout(() => current.abort(), 15000);
    try {
      const { hits } = await api('/task-nodes/search', { query }, current.signal);
      if (request !== current || current.signal.aborted) return;
      for (const hit of hits) state.hits.set(hit.key, hit);
    } catch {
      if (request !== current) return;
      state.error = '历史对话检索失败，仅显示目录匹配';
    } finally {
      clearTimeout(timeout);
      if (request === current) {
        state.pending = false;
        render();
        const action = afterSearch;
        afterSearch = undefined;
        action?.();
      }
    }
  }
  return state;
}

export function idMatchGroup(n, raw) {
  const idQuery = raw.replace(/^#+/, '');
  if (!idQuery) return;
  const ids = [n.task?.id, n.session?.id, n.record?.taskId, n.record?.sessionId];
  if (ids.some((id) => id?.toLowerCase().startsWith(idQuery))) return 0;
  if (idQuery.length >= 4 && ids.some((id) => id?.toLowerCase().includes(idQuery))) return 1;
}

export function matchGroup(n, q, hits) {
  const raw = q.trim().toLowerCase();
  const title = n.title.toLowerCase();
  const group = idMatchGroup(n, raw);
  if (title === raw || group === 0) return 0;
  if (title.includes(raw) || group === 1) return 1;
  return hits.has(n.key) ? 2 : 3;
}

export function compareMatches(a, b, q, hits) {
  return (
    matchGroup(a, q, hits) - matchGroup(b, q, hits) ||
    (hits.get(b.key)?.score ?? 0) - (hits.get(a.key)?.score ?? 0)
  );
}

const labels = {
  id: '任务 / 会话 ID',
  title: '任务名称',
  objective: '任务目标',
  user: '你的消息',
  assistant: 'Agent 回复',
  criteria: '验收条件',
  summary: '交付摘要',
};

export function appendMatch(pick, hit, el) {
  if (!hit) return;
  const { source, snippet, ranges } = hit;
  const line = el('span', 'search-excerpt');
  // ID snippets already specify whether the match belongs to the task or its session.
  const idLabel = source === 'id' ? snippet.match(/^(?:任务|会话) ID /)?.[0] : '';
  line.append(el('span', 'search-source', idLabel?.trim() || labels[source]));
  let from = idLabel?.length || 0;
  for (const [start, end] of ranges) {
    if (end <= from) continue;
    line.append(
      snippet.slice(from, start),
      el('mark', '', snippet.slice(Math.max(from, start), end)),
    );
    from = end;
  }
  line.append(snippet.slice(from));
  line.title = snippet;
  pick.append(line);
  if (pick.hasAttribute('aria-label'))
    pick.setAttribute(
      'aria-label',
      [pick.getAttribute('aria-label'), idLabel ? '' : labels[source], snippet]
        .filter(Boolean)
        .join(' · '),
    );
}
