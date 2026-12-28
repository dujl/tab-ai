import { nodeIdentifiers } from './task-structure.js';
import { formatElapsed } from './workbench-extras.js';

export function createSplitPaneState({ read, save, key = 'split-pane' }) {
  let stored;
  try {
    stored = JSON.parse(read(key));
  } catch {
    // A missing or invalid local preference starts with a closed pane.
  }
  let open = stored?.open === true;
  let sessionId =
    typeof stored?.sessionId === 'string' && stored.sessionId ? stored.sessionId : null;
  const get = () => ({ open, sessionId });
  function update(visible, id) {
    open = visible;
    sessionId = id || null;
    save(key, JSON.stringify(get()));
    return get();
  }
  return {
    get,
    openWith: (id) => update(true, id),
    close: () => update(false, sessionId),
    toggle: (fallback) => update(!open, open ? sessionId : sessionId || fallback),
    swap(primarySessionId) {
      if (!sessionId || !primarySessionId || sessionId === primarySessionId) return;
      const nextPrimary = sessionId;
      update(open, primarySessionId);
      return { nextPrimary, nextPinned: primarySessionId };
    },
    reconcile(sessions, primarySessionId) {
      if (sessionId && !sessions.some((s) => s.id === sessionId)) return update(open, null);
      if (open && sessionId && sessionId === primarySessionId)
        return update(true, pickWatchCandidate(sessions, primarySessionId));
      return get();
    },
  };
}

export function pickWatchCandidate(sessions, primarySessionId) {
  const busy = (s) => ['running', 'waiting'].includes(s.status);
  let best;
  for (const s of sessions) {
    if (s.id === primarySessionId || s.status === 'closed') continue;
    if (
      !best ||
      (busy(s) && !busy(best)) ||
      (busy(s) === busy(best) && (s.updatedAt ?? 0) > (best.updatedAt ?? 0))
    )
      best = s;
  }
  return best?.id ?? null;
}

const statusLabels = {
  running: '运行中',
  waiting: '等待处理',
  idle: '空闲',
  closed: '已关闭',
  interrupted: '已中断',
  error: '发生错误',
  detached: '原生终端中',
};
const agents = {
  codex: 'Codex',
  claude: 'Claude Code',
  opencode: 'OpenCode',
  traecli: 'TRAE CLI',
  agy: 'Antigravity CLI',
  pi: 'Pi',
};

export function formatSplitStatus(session) {
  const tone = session.status;
  const run = tone === 'running' && session.activeRun;
  const meta = [
    agents[session.agent] || session.agent,
    run?.tool,
    Number.isFinite(run?.startedAt) && formatElapsed(run.startedAt),
  ]
    .filter(Boolean)
    .join(' · ');
  return { label: statusLabels[tone] || tone, tone, meta };
}

export function splitWatchOptions(sessions, tasks, primarySessionId, pinnedSessionId, titleFn) {
  const bySession = new Map(tasks.map((task) => [task.sessionId, task]));
  const busy = (s) => Number(['running', 'waiting'].includes(s.status));
  const icons = {
    running: '●',
    waiting: '◉',
    idle: '○',
    closed: '◌',
    error: '!',
    interrupted: 'Ⅱ',
  };
  return sessions
    .filter((s) => s.id !== primarySessionId && (s.status !== 'closed' || s.id === pinnedSessionId))
    .sort((a, b) => busy(b) - busy(a) || (b.updatedAt || 0) - (a.updatedAt || 0))
    .map((session) => {
      const task = bySession.get(session.id);
      const { badge } = nodeIdentifiers({ task, session });
      return [
        session.id,
        `${icons[session.status] || '○'} ${task?.title || titleFn(session)} · ${badge}`,
      ];
    });
}
