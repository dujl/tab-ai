import { taskPath } from './task-structure.js';
import { appendMatch, compareMatches, matchGroup } from './history-search.js';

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
export function createWorkNavigation({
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
      top.append(label, suffix);
      pick.append(top);
      const queued = n.record.presentation?.queuedMessages;
      const detail = isArchived(n) ? '' : n.record.presentation?.detail;
      if (flat && isArchived(n)) pick.append(el('small', 'work-history-meta', status));
      if (!entry && queued)
        pick.append(el('small', 'work-parent work-reason', queued + ' 条消息排队'));
      if (
        !entry &&
        !flat &&
        detail &&
        !['completed', 'paused', 'archived'].includes(n.displayState)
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
      pick.title = [parentPath, n.title, status, branch?.label, n.record.workspace, n.key]
        .filter(Boolean)
        .join(' · ');
      pick.setAttribute(
        'aria-label',
        [n.title, status, entry && tag, branch?.label, parentPath].filter(Boolean).join(' · '),
      );
      if (!entry || entry.included) appendMatch(pick, hits.get(n.key), el);
      wrap.append(pick);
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
          ? ['编号或名称匹配', '名称匹配', '内容匹配 · 按相关度', '路径或其他信息匹配'][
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
      for (const n of workRoots(tree, pins, selectedKey, hidden)) walk(n, 0);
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
