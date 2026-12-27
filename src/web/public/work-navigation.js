import {
  detectWorkspaceConflicts,
  groupNodesByWorkspace,
  shiftSelectRange,
  formatElapsed,
} from './workbench-extras.js';
import { confirmAction } from './action-dialog.js';
import { nodeIdentifiers, taskPath } from './task-structure.js';
import { appendMatch, compareMatches, matchGroup } from './history-search.js';

export const conflictLabel = (conflict) =>
  `⚠ ${conflict.count} 个并发写入${conflict.overlap === 'nested' ? '（目录重叠）' : ''}`;
const created = (n) => n.task?.createdAt || n.session?.createdAt || 0;
export const recentAt = (n) =>
  Math.max(created(n), n.record?.lastUserAt || 0, n.record?.lastProgressAt || 0);
export const byProgress = (a, b) => recentAt(b) - recentAt(a) || a.key.localeCompare(b.key);
export const compareCreated = (a, b) => created(a) - created(b) || a.key.localeCompare(b.key);
// Older servers also return completed for an Agent's own delivery. A missing
// user decision is never implicit acceptance, even if the session was closed.
export const awaitingUserReview = (task) =>
  !!task &&
  !task.parentId &&
  task.state === 'completed' &&
  (!task.userAcceptance || task.userAcceptance.revision !== task.revision);
export const isArchived = (n) =>
  n.session?.status === 'closed' ||
  n.task?.state === 'cancelled' ||
  n.record?.goalState === 'cancelled' ||
  ['archived', 'closed', 'cancelled'].includes(n.record?.presentation?.state);
export function isHistory(n) {
  // History also lists closed conversations, even when an older server
  // marked their paused task as non-historical. This is not acceptance.
  if (isArchived(n)) return true;
  if (n.displayState === 'attention' || n.record?.goalState === 'user_review') return false;
  if (typeof n.record?.presentation?.history === 'boolean') return n.record.presentation.history;
  if (n.record?.presentation?.warning) return false;
  if (n.task && !n.task.parentId)
    return n.task.state === 'completed' && !awaitingUserReview(n.task);
  return (n.record?.goalState ?? n.task?.state) === 'completed';
}

export function describeArchiveImpact({ tasks = [], sessions = [], taskNodes = [] }, sessionId) {
  const impact = {
    total: 0,
    closable: [],
    running: 0,
    attention: 0,
    detached: [],
    noSession: [],
    titles: [],
  };
  if (!sessionId) return impact;
  const rootId =
    tasks.find((t) => t.sessionId === sessionId)?.id ??
    taskNodes.find((n) => n.sessionId === sessionId)?.taskId;
  if (!rootId || !tasks.some((t) => t.parentId === rootId)) return impact;

  const children = new Map();
  for (const task of tasks) {
    if (!task.parentId) continue;
    if (!children.has(task.parentId)) children.set(task.parentId, []);
    children.get(task.parentId).push(task);
  }
  const bySession = new Map(sessions.map((s) => [s.id, s]));
  const records = new Map(taskNodes.map((n) => [n.taskId, n]));
  const sessionRecords = new Map(taskNodes.map((n) => [n.sessionId, n]));
  const visited = new Set([rootId]);
  const queue = [...children.get(rootId)];
  for (const task of queue) {
    if (visited.has(task.id)) continue;
    visited.add(task.id);
    // An archived branch can still have active grandchildren.
    queue.push(...(children.get(task.id) || []));
    const session = bySession.get(task.sessionId);
    const record = records.get(task.id) ?? (task.sessionId && sessionRecords.get(task.sessionId));
    const displayState = record?.presentation?.state;
    const node = { task, session, record, displayState };
    // A completed interactive task can still have an open conversation.
    if (
      task.state === 'completed'
        ? task.executionMode !== 'interactive' || isArchived(node)
        : isHistory(node)
    )
      continue;

    impact.total++;
    if (!session) impact.noSession.push(task);
    else if (session.status === 'detached') impact.detached.push(task);
    else impact.closable.push(task);
    if (session?.status === 'running' || displayState === 'active') impact.running++;
    if (
      ['review', 'blocked'].includes(task.state) ||
      session?.status === 'waiting' ||
      displayState === 'attention'
    )
      impact.attention++;
    if (impact.titles.length < 4) impact.titles.push(task.title || record?.title || '未命名子任务');
  }
  return impact;
}

export function buildArchiveDialogSpec(impact, { parentClosed = false } = {}) {
  const { total, closable, running, attention, detached, noSession, titles } = impact;
  const summary = [];
  if (running) summary.push(`运行中 ${running} 项`);
  if (attention) summary.push(`待验收或待处理 ${attention} 项`);
  if (detached.length) summary.push(`原生终端中 ${detached.length} 项`);
  const lines = [
    `还有 ${total} 个子任务未结束${summary.length ? '（' + summary.join('，') + '）' : ''}。`,
  ];
  const sample = titles.slice(0, 4);
  if (sample.length)
    lines.push(
      sample.map((title) => `「${title}」`).join('、') +
        (total > sample.length ? `等 ${total} 项。` : '。'),
    );
  if (!parentClosed) lines.push('仅归档当前任务，任务树仍会留在活跃列表中。');
  if (detached.length) lines.push('要归档终端接管中的子任务，请先退出原生终端并交回会话。');
  if (noSession.length) lines.push(`${noSession.length} 个子任务尚未建立会话，暂时无法归档。`);
  return {
    title: parentClosed ? '归档剩余子任务' : '归档任务及子任务',
    detail: lines.join('\n'),
    primary: parentClosed
      ? `归档剩余子任务（${closable.length}）`
      : closable.length
        ? `一并归档（共 ${1 + closable.length} 项）`
        : '仅归档当前任务',
    secondary: !parentClosed && closable.length ? '仅归档当前任务' : '',
  };
}

export const doneCount = (n) =>
  n.children.filter((c) => c.record?.goalState === 'completed').length;

const historyAt = (n) => Math.max(recentAt(n), n.task?.userAcceptance?.at || 0);

// Project the existing hierarchy. An unfinished ancestor can supply a path,
// but never counts as an archived task or changes the date of its branch.
export function historyTree(tree, matches) {
  const entries = new Map();
  function collect(n) {
    const included = isHistory(n) && (!matches || matches.has(n.key));
    const children = n.children.filter(collect);
    if (!included && !children.length) return false;
    let count = Number(included);
    let stamp = included ? historyAt(n) : 0;
    for (const child of children) {
      const entry = entries.get(child.key);
      count += entry.count;
      stamp = Math.max(stamp, entry.stamp);
    }
    entries.set(n.key, { included, children, count, stamp });
    return true;
  }
  const roots = tree.roots
    .filter(collect)
    .sort(
      (a, b) => entries.get(b.key).stamp - entries.get(a.key).stamp || a.key.localeCompare(b.key),
    );
  const count = roots.reduce((total, root) => total + entries.get(root.key).count, 0);
  return { roots, entries, count };
}

export function workRoots(tree, pins, selectedKey, hidden = new Set()) {
  const scores = new Map();
  function score(n) {
    // A closed conversation can still have a delivery awaiting review.
    let active =
        !isHistory(n) ||
        n.displayState === 'attention' ||
        n.record?.goalState === 'user_review' ||
        awaitingUserReview(n.task),
      stamp = recentAt(n);
    for (const child of n.children) {
      const childScore = score(child);
      active ||= childScore.active;
      stamp = Math.max(stamp, childScore.stamp);
    }
    if (!active && isArchived(n)) hidden.add(n.key);
    const result = { active, stamp };
    scores.set(n.key, result);
    return result;
  }
  const selected = taskPath(tree, selectedKey)[0];
  return tree.roots
    .filter((n) => score(n).active || (!isArchived(n) && (pins.has(n.key) || n === selected)))
    .sort(
      (a, b) =>
        Number(pins.has(b.key)) - Number(pins.has(a.key)) ||
        scores.get(b.key).stamp - scores.get(a.key).stamp ||
        a.key.localeCompare(b.key),
    );
}
export function timeGroup(stamp, now = new Date()) {
  if (!stamp) return '时间未知';
  const day = new Date(stamp);
  if (day.toDateString() === now.toDateString()) return '今天';
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (day.toDateString() === yesterday.toDateString()) return '昨天';
  if (day.getMonth() === now.getMonth() && day.getFullYear() === now.getFullYear())
    return '本月更早';
  return day.toLocaleDateString('zh-CN', { year: 'numeric', month: 'long' });
}
export function appendContextBar(parent, usage, el) {
  if (typeof usage?.contextPercent !== 'number') return;
  const pct = Math.min(100, Math.max(0, usage.contextPercent));
  const bar = el('span', 'session-ctx-bar');
  bar.title = '上下文 ' + (usage.contextShort ?? usage.context ?? pct + '%');
  const fill = el('span', `session-ctx-fill${pct >= 90 ? ' danger' : pct >= 75 ? ' warn' : ''}`);
  if (fill.style) fill.style.width = pct.toFixed(1) + '%';
  bar.append(fill);
  parent.append(bar);
}

export function createWorkNavigation({
  onPinWatch,
  unread = new Set(),
  api,
  refresh,
  el,
  button,
  filter,
  choose,
  read,
  save,
  clearFilters,
  markDrafts,
  shortTime,
  unfold,
}) {
  const $ = (id) => document.getElementById(id);
  const setFor = (key) => {
    try {
      const items = JSON.parse(read(key));
      if (Array.isArray(items)) return new Set(items.filter((x) => typeof x === 'string'));
    } catch {}
    return new Set();
  };
  const pins = setFor('pins'),
    expanded = setFor('expanded'),
    historyCollapsed = setFor('history-collapsed'),
    searchCollapsed = new Set(),
    positions = new Map();
  const tabs = el('div', 'work-views'),
    tools = el('div', 'work-tools'),
    list = $('sessions');
  const pending = button(
    '',
    () => {
      attention = !attention;
      if (attention) for (const n of current.inbox.attention) reveal(n.node.key);
      draw();
    },
    'work-attention',
  );
  const clear = button(
    '清除筛选',
    () => {
      filter.open = false;
      clearFilters();
    },
    'work-clear',
  );
  const locate = button(
    '在树中定位',
    () => {
      unfold();
      switchView('tree');
    },
    'work-locate',
  );
  const pin = button(
    '',
    () => {
      const target = taskPath(current.tree, current.selectedKey)[0];
      if (!target) return;
      toggle(pins, target.key, 'pins');
      draw(true);
    },
    'work-pin',
  );
  const caption = el('span', '');
  caption.setAttribute('role', 'status');
  const foldHistory = el('button', 'work-history-fold');
  foldHistory.type = 'button';
  foldHistory.hidden = true;
  let view = 'tree',
    current,
    attention = false,
    lastScope = '',
    previousKey,
    forceReveal = false;
  for (const [k, title] of [
    ['tree', '任务树'],
    ['recent', '最近'],
    ['history', '历史'],
  ]) {
    const tab = button(title, () => switchView(k));
    tab.dataset.mode = k;
    tabs.append(tab);
  }
  filter.before(tabs, tools);
  tools.append(pending, caption, foldHistory, clear, filter);
  const folded = setFor('folded-workspaces'),
    selectedKeys = new Set();
  let grouped = read('grouped') === 'true',
    multi = false,
    submitting = false,
    anchor,
    visible = [];
  const group = button('按目录分组', () => {
    grouped = !grouped;
    save('grouped', String(grouped));
    draw();
  });
  const selectMany = button('多选', () => setMulti(!multi));
  const quick = button('一键归档已完成', () => submit('archive', completed()));
  const actions = el('div', 'work-tools work-batch-tools');
  actions.append(group, selectMany, quick);
  tools.after(actions);
  const batch = el('div', 'work-tools work-batch'),
    summary = el('strong'),
    feedback = el('div', 'work-batch-result');
  feedback.setAttribute('role', 'status');
  batch.hidden = true;
  list.after(batch, feedback);
  function completed() {
    return [...current.tree.nodes.values()].filter(
      (n) =>
        n.session &&
        !isArchived(n) &&
        isHistory(n) &&
        n.record.goalState !== 'user_review' &&
        !['running', 'waiting', 'detached'].includes(n.session.status) &&
        (n.task?.state === 'completed' || n.record.goalState === 'completed'),
    );
  }
  function setMulti(value) {
    multi = value;
    anchor = undefined;
    selectedKeys.clear();
    feedback.textContent = '';
    draw();
  }
  function updateBatch() {
    selectMany.setAttribute('aria-pressed', String(multi));
    selectMany.disabled = submitting;
    quick.disabled = submitting || !completed().length;
    batch.hidden = !multi;
    summary.textContent = '已选 ' + selectedKeys.size + ' 项';
    for (const b of batch.querySelectorAll('button'))
      b.disabled = submitting || (!!b.dataset.action && !selectedKeys.size);
  }
  async function submit(action, nodes) {
    if (submitting || !nodes.length) return;
    if (
      action === 'cancel' &&
      !(await confirmAction(
        '取消 ' + nodes.length + ' 项',
        '编排任务及其下级将被取消，普通会话将关闭。',
      ))
    )
      return;
    submitting = true;
    feedback.textContent = '处理中…';
    draw();
    const failures = [];
    let sent = 0;
    try {
      while (sent < nodes.length) {
        const chunk = nodes.slice(sent, sent + 100);
        const targets = chunk.map((n) => ({ sessionId: n.session?.id, taskId: n.task?.id }));
        const { results } = await api('/task-nodes/batch', { action, targets });
        results.forEach((result, i) => {
          if (result.ok) selectedKeys.delete(chunk[i].key);
          else failures.push(chunk[i].title + ' · ' + result.error);
        });
        sent += chunk.length;
      }
      if (!failures.length) setMulti(false);
      feedback.textContent = failures.length
        ? '成功 ' +
          (sent - failures.length) +
          ' 项，失败 ' +
          failures.length +
          ' 项\n' +
          failures.join('\n')
        : '已处理 ' + sent + ' 项';
    } catch (error) {
      feedback.textContent = [...failures, error.message].join('\n');
    } finally {
      submitting = false;
      draw();
      await refresh();
    }
  }
  batch.append(
    summary,
    button('全选当前', () => {
      for (const n of visible) selectedKeys.add(n.key);
      draw();
    }),
    button('退出多选', () => setMulti(false)),
  );
  for (const [action, label] of Object.entries({
    archive: '归档',
    pause: '暂停',
    resume: '恢复',
    cancel: '取消',
  })) {
    const b = button(label, () =>
      submit(action, [...selectedKeys].map((key) => current.tree.nodes.get(key)).filter(Boolean)),
    );
    b.dataset.action = action;
    batch.append(b);
  }
  function updateElapsed() {
    for (const pill of list.querySelectorAll('[data-started-at]'))
      pill.textContent = pill.dataset.tool + ' · ' + formatElapsed(Number(pill.dataset.startedAt));
  }
  window.setInterval(() => {
    if (!document.hidden) updateElapsed();
  }, 1000);
  function toggle(set, key, storage) {
    if (set.has(key)) set.delete(key);
    else set.add(key);
    if (storage) save(storage, JSON.stringify([...set]));
  }
  function reveal(key) {
    for (const p of taskPath(current.tree, key).slice(0, -1)) expanded.add(p.key);
  }
  function switchView(next) {
    view = next;
    attention = false;
    filter.open = false;
    forceReveal = next !== 'recent';
    if (current?.filtering) clearFilters();
    else draw();
  }
  function draw(reposition = false) {
    if (!current) return;
    const { tree, inbox, matches, selectedKey, filtering, query, historySearch, nodeState } =
      current;
    const { hits, pending: searching, error } = historySearch;
    const archive = view === 'history' ? historyTree(tree, filtering ? matches : null) : null;
    const flat = !archive && (filtering || view === 'recent');
    const scope = filtering
      ? archive
        ? 'history-search'
        : 'search'
      : attention
        ? 'attention'
        : view;
    const collapsed = filtering ? searchCollapsed : historyCollapsed;
    const storage = filtering ? undefined : 'history-collapsed';
    if (lastScope) positions.set(lastScope, list.scrollTop);
    if (filtering && (lastScope !== scope || searching)) positions.delete(scope);
    const jump =
      !flat &&
      (reposition ||
        previousKey !== selectedKey ||
        forceReveal ||
        (lastScope.endsWith('search') && !filtering));
    const path = taskPath(tree, selectedKey);
    if (jump) {
      if (!archive) reveal(selectedKey);
      else if (archive.entries.has(selectedKey))
        for (const p of path.slice(0, -1)) collapsed.delete(p.key);
    }
    if (!previousKey && path.length && !read('expanded')) expanded.add(selectedKey);
    const root = path[0];
    pin.hidden = !root;
    pin.textContent = pins.has(root?.key) ? '★ 已置顶' : '☆ 置顶';
    pin.title = '置顶主任务 · ' + (root?.title || '');
    pin.setAttribute('aria-pressed', String(pins.has(root?.key)));
    locate.hidden = view === 'tree' && !filtering && !attention;
    for (const b of tabs.children)
      b.setAttribute('aria-pressed', String((!filtering || !!archive) && view === b.dataset.mode));
    const reasons = new Map(inbox.attention.map((r) => [r.node.key, r.label]));
    for (const n of tree.nodes.values())
      if (n.displayState === 'attention' && !reasons.has(n.key)) reasons.set(n.key, nodeState(n));
    const counts = new Map();
    for (const key of reasons.keys())
      for (const p of taskPath(tree, key)) counts.set(p.key, 1 + (counts.get(p.key) || 0));
    if (attention && lastScope !== 'attention') for (const key of reasons.keys()) reveal(key);
    pending.hidden = view !== 'tree' || filtering;
    pending.textContent = '待我处理 ' + reasons.size;
    pending.setAttribute('aria-pressed', String(attention));
    clear.hidden = !filtering;
    caption.hidden = !flat && !archive;
    caption.textContent = filtering
      ? searching
        ? '搜索中…'
        : (archive ? archive.count : matches.size) + ' 项匹配'
      : archive
        ? '历史 ' + archive.count + ' 项'
        : '按推进时间 · 最近 10 项';
    foldHistory.hidden = true;
    if (archive) {
      const branches = [...archive.entries]
        .filter(([, entry]) => entry.children.length)
        .map(([key]) => key);
      const expandAll = branches.some((key) => collapsed.has(key));
      foldHistory.hidden = !branches.length;
      foldHistory.textContent = expandAll ? '全部展开' : '全部收起';
      foldHistory.onclick = () => {
        for (const key of branches) {
          if (expandAll) collapsed.delete(key);
          else collapsed.add(key);
        }
        if (storage) save(storage, JSON.stringify([...collapsed]));
        draw();
      };
    }
    const hidden = new Set();
    const workChildren = (n) => n.children.filter((c) => !hidden.has(c.key));
    visible = [];
    const selectedSession = tree.nodes.get(selectedKey)?.session?.id;
    unread.delete(selectedSession);
    for (const key of selectedKeys) if (!tree.nodes.has(key)) selectedKeys.delete(key);
    group.hidden = flat || !!archive;
    group.setAttribute('aria-pressed', String(grouped));
    const out = [];
    if (error) out.push(el('p', 'empty-inline', error));
    let active,
      count = 0;
    function row(n, depth = 0) {
      count++;
      const entry = archive?.entries.get(n.key);
      const selected = n.key === selectedKey,
        isBranch = !flat && (entry?.children ?? workChildren(n)).length > 0;
      const wrap = el('div', 'work-nav-row');
      if (entry) wrap.classList.add('history-row');
      wrap.setAttribute('role', 'listitem');
      wrap.style.setProperty('--level', String(Math.min(depth, 5)));
      if (depth) wrap.classList.add('nested');
      if (selected) wrap.classList.add('selected');
      if (!entry || entry.included) {
        visible.push(n);
        if (multi) {
          const checkbox = el('input', 'work-check');
          checkbox.type = 'checkbox';
          checkbox.checked = selectedKeys.has(n.key);
          checkbox.disabled = submitting;
          checkbox.setAttribute('aria-label', '选择 ' + n.title);
          checkbox.onclick = (e) => {
            const range = e.shiftKey
              ? shiftSelectRange(
                  visible.map((item) => item.key),
                  anchor,
                  n.key,
                )
              : [n.key];
            for (const key of range) {
              if (checkbox.checked) selectedKeys.add(key);
              else selectedKeys.delete(key);
            }
            if (!e.shiftKey || !anchor) anchor = n.key;
            draw();
          };
          wrap.append(checkbox);
        }
      }
      if (isBranch) {
        const open = entry ? !collapsed.has(n.key) : expanded.has(n.key);
        const arrow = button(
          open ? '⌄' : '›',
          () => {
            if (entry) toggle(collapsed, n.key, storage);
            else toggle(expanded, n.key, 'expanded');
            draw();
            [...list.querySelectorAll('.work-fold')]
              .find((b) => b.dataset.branch === n.key)
              ?.focus({ preventScroll: true });
          },
          'work-fold',
        );
        arrow.dataset.branch = n.key;
        arrow.setAttribute('aria-label', (open ? '收起' : '展开') + n.title);
        arrow.setAttribute('aria-expanded', String(open));
        wrap.append(arrow);
      }
      const pick = button('', () => choose(n), 'work-item');
      if (entry && !entry.included) pick.dataset.pathOnly = 'true';
      pick.dataset.nodeKey = n.key;
      pick.setAttribute('aria-current', String(selected));
      if (selected) active = pick;
      const reason = reasons.get(n.key),
        branch = inbox.branches.get(n.key),
        waiting = counts.get(n.key);
      const status = nodeState(n);
      pick.dataset.kind =
        {
          attention: 'pending',
          active: 'busy',
          paused: 'closed',
          archived: 'closed',
          cancelled: 'closed',
          completed: 'done',
        }[n.displayState] || 'idle';
      const top = el('span', 'work-item-top');
      if (branch) pick.dataset.kind = 'pending';
      let tag =
        branch &&
        (branch.sources.some((entry) => entry.node !== n) ? '下级 ' : '') + (branch?.label || '');
      if (entry) {
        if (entry.included) tag = historyAt(n) ? shortTime(historyAt(n)) : '';
        else tag = '上级路径';
      } else if (!tag) {
        if (flat) tag = shortTime(recentAt(n));
        else if (reason) tag = reason;
        else if (!expanded.has(n.key) && waiting) tag = waiting + ' 待处理';
        else if (isBranch && n.displayState === 'active')
          tag = doneCount(n) + '/' + n.children.length;
        else tag = n.displayState === 'completed' ? '' : status;
      }
      const label = el('strong', '', (pins.has(n.key) ? '★ ' : '') + n.title);
      const suffix = el('span', 'work-time', tag);
      if (flat) suffix.title = new Date(recentAt(n)).toLocaleString('zh-CN');
      if (entry?.included && tag) suffix.title = new Date(historyAt(n)).toLocaleString('zh-CN');
      if (unread.has(n.session?.id)) {
        const dot = el('span', 'unread-dot');
        dot.title = '有新进展';
        top.append(dot);
      }
      top.append(label);
      pick.append(top);
      const ids = nodeIdentifiers(n);
      const metadata = el('span', 'work-item-meta');
      if (ids.badge) metadata.append(el('code', 'work-item-id', ids.badge));
      if (tag) metadata.append(suffix);
      if (ids.badge || tag) pick.append(metadata);
      appendContextBar(pick, current.sessionUsage?.[n.session?.id], el);
      const conflict = current.workspaceConflicts?.[n.session?.id];
      if (conflict) pick.append(el('small', 'work-conflict', conflictLabel(conflict)));
      const run = n.session?.activeRun;
      if (run && n.session.status === 'running') {
        const pill = el('small', 'work-run');
        pill.dataset.startedAt = run.startedAt;
        pill.dataset.tool = run.tool || '运行中';
        pick.append(pill);
      }
      const queued = n.record.presentation?.queuedMessages;
      const detail = isArchived(n) ? '' : n.record.presentation?.detail;
      if (flat && isArchived(n)) pick.append(el('small', 'work-history-meta', status));
      if (!entry && queued)
        pick.append(el('small', 'work-parent work-reason', queued + ' 条消息排队'));
      if (
        !entry &&
        !flat &&
        detail &&
        !['completed', 'paused', 'archived', 'cancelled'].includes(n.displayState)
      ) {
        const info = [
          tag !== status ? status : '',
          tag !== detail &&
          !(n.record.presentation.action === 'request' && n.displayState !== 'attention')
            ? detail
            : '',
        ]
          .filter(Boolean)
          .join(' · ');
        if (info) pick.append(el('small', 'work-parent work-reason', info));
      }
      if (entry) {
        const descendants = entry.count - Number(entry.included);
        pick.append(
          el(
            'small',
            'work-history-meta',
            [status, descendants ? '下级 ' + descendants + ' 项' : ''].filter(Boolean).join(' · '),
          ),
        );
      }
      const parentPath = taskPath(tree, n.key)
        .slice(0, -1)
        .map((p) => p.title)
        .join(' / ');
      if (flat) pick.append(el('small', 'work-parent', (parentPath || '主任务') + ' · ' + status));
      if (depth > 5)
        pick.append(
          el(
            'small',
            'work-parent',
            '第 ' + (depth + 1) + ' 层 · ' + tree.nodes.get(n.parentKey)?.title,
          ),
        );
      pick.title = [parentPath, n.title, status, branch?.label, n.record.workspace]
        .filter(Boolean)
        .join(' · ');
      if (ids.tooltip) pick.title += '\n' + ids.tooltip;
      pick.setAttribute(
        'aria-label',
        [n.title, ids.summary, status, entry && tag, branch?.label, parentPath]
          .filter(Boolean)
          .join(' · '),
      );
      if (!entry || entry.included) appendMatch(pick, hits.get(n.key), el);
      wrap.append(pick);
      if (
        onPinWatch &&
        n.session &&
        n.session.status !== 'closed' &&
        n.session.id !== selectedSession
      ) {
        const pin = button('分屏', () => onPinWatch(n.session.id), 'work-split-pin');
        pin.title = '在右侧分屏盯盘中打开';
        pin.setAttribute('aria-label', '分屏盯盘：' + n.title);
        wrap.append(pin);
      }
      out.push(wrap);
    }
    if (archive) {
      function walk(n, depth) {
        row(n, depth);
        if (!collapsed.has(n.key))
          for (const child of archive.entries.get(n.key).children) walk(child, depth + 1);
      }
      let last;
      for (const root of archive.roots) {
        const group = timeGroup(archive.entries.get(root.key).stamp);
        if (group !== last) out.push(el('p', 'task-list-label', group));
        last = group;
        walk(root, 0);
      }
    } else if (flat) {
      const q = query.trim().toLowerCase();
      const items = [...tree.nodes.values()]
        .filter((n) => (filtering ? matches.has(n.key) : !isArchived(n)))
        .sort((a, b) => (q ? compareMatches(a, b, q, hits) : 0) || byProgress(a, b));
      let last;
      for (const n of !filtering && view === 'recent' ? items.slice(0, 10) : items) {
        const g = q
          ? ['编号或名称匹配', '编号或名称部分匹配', '内容匹配 · 按相关度', '路径或其他信息匹配'][
              matchGroup(n, q, hits)
            ]
          : timeGroup(recentAt(n));
        if (last !== g) out.push(el('p', 'task-list-label', g));
        last = g;
        row(n);
      }
    } else {
      function walk(n, d) {
        if (attention && !counts.has(n.key)) return;
        row(n, d);
        if (expanded.has(n.key)) for (const c of workChildren(n)) walk(c, d + 1);
      }
      const roots = workRoots(tree, pins, selectedKey, hidden).filter(
        (n) => !attention || counts.has(n.key),
      );
      if (!grouped) for (const n of roots) walk(n, 0);
      else {
        const conflicts = detectWorkspaceConflicts(
          [...tree.nodes.values()].map((n) => n.session).filter(Boolean),
          current.workspaceConflicts,
        );
        for (const { workspace, nodes } of groupNodesByWorkspace(roots)) {
          if (jump && nodes.includes(root) && folded.has(workspace))
            toggle(folded, workspace, 'folded-workspaces');
          const closed = folded.has(workspace);
          const header = button(
            '',
            () => {
              toggle(folded, workspace, 'folded-workspaces');
              draw();
            },
            'work-group',
          );
          header.title = workspace;
          header.setAttribute('aria-expanded', String(!closed));
          header.append(
            el('span', '', (closed ? '› ' : '⌄ ') + workspace),
            el('span', '', String(nodes.length)),
          );
          const writers = conflicts.get(workspace);
          if (writers) header.append(el('span', 'work-conflict', '⚠ ' + writers + ' 个并发写入'));
          out.push(header);
          if (!closed) for (const n of nodes) walk(n, 0);
        }
      }
    }
    list.replaceChildren(
      ...(out.length
        ? out
        : [
            el(
              'p',
              'empty-inline',
              filtering
                ? searching
                  ? '正在搜索历史对话…'
                  : query
                    ? '没有匹配任务，试试描述目标或输入几个关键词'
                    : '没有匹配任务'
                : attention
                  ? '暂无待处理任务'
                  : view === 'history'
                    ? '暂无历史任务'
                    : '暂无任务',
            ),
          ]),
    );
    updateElapsed();
    updateBatch();
    $('count').textContent = String(archive?.count ?? count);
    list.scrollTop = positions.get(scope) || 0;
    if (jump && active) {
      const area = list.getBoundingClientRect(),
        target = active.getBoundingClientRect();
      if (target.top < area.top || target.bottom > area.bottom)
        list.scrollTop += target.top - area.top - area.height / 3;
    }
    lastScope = scope;
    previousKey = selectedKey;
    forceReveal = false;
    markDrafts();
  }
  return {
    pin,
    locate,
    inTree: () => view === 'tree' && !current?.filtering && !attention,
    jump(index) {
      const node = visible.filter((n) => n.session)[index];
      if (!node) return false;
      choose(node);
      return true;
    },
    redrawUnread: () => {
      if (current) draw();
    },
    sidebar(data) {
      const previous = current?.tree.nodes.get(data.selectedKey);
      const next = data.tree.nodes.get(data.selectedKey);
      const reopened =
        view === 'history' &&
        current?.selectedKey === data.selectedKey &&
        previous &&
        isHistory(previous) &&
        next &&
        !isHistory(next);
      if (data.filterKey !== current?.filterKey) searchCollapsed.clear();
      current = data;
      if (reopened) switchView('tree');
      else draw();
    },
    revealSelected() {
      switchView('tree');
    },
  };
}
