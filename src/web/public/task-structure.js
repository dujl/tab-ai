export function shortId(id) {
  return typeof id === 'string' && id.trim() ? id.trim().slice(0, 8) : '';
}

export function nodeIdentifiers(node) {
  const taskId = node?.task?.id || node?.record?.taskId || '';
  const sessionId = node?.session?.id || node?.record?.sessionId || '';
  const primaryId = taskId || sessionId;
  const primaryShort = shortId(primaryId);
  const taskShort = shortId(taskId);
  const sessionShort = shortId(sessionId);
  const distinctSession = Boolean(taskId && sessionId && taskId !== sessionId);
  const badge = primaryShort ? '#' + primaryShort : '';
  return {
    taskId,
    sessionId,
    primaryId,
    primaryShort,
    taskShort,
    sessionShort,
    distinctSession,
    badge,
    summary: distinctSession ? '#' + taskShort + ' · 会话 ' + sessionShort : badge,
    tooltip: [
      taskId && '任务 ID：' + taskId,
      sessionId && sessionId !== taskId && '会话 ID：' + sessionId,
    ]
      .filter(Boolean)
      .join('\n'),
  };
}

export function appendNodeId(parent, node) {
  const { badge, tooltip } = nodeIdentifiers(node);
  if (!badge) return;
  const code = document.createElement('code');
  code.className = 'node-short-id';
  code.textContent = badge;
  code.title = tooltip;
  parent.append(code);
}

const copyTimers = new WeakMap();
export async function copyWithFeedback(copy, text, button, label) {
  let ok;
  try {
    ok = (await copy(text, button)) !== false;
  } catch {
    ok = false;
  }
  clearTimeout(copyTimers.get(button));
  button.textContent = ok ? '已复制' : '复制失败';
  copyTimers.set(
    button,
    setTimeout(() => {
      button.textContent = label;
    }, 1400),
  );
}

export async function copyText(text) {
  try {
    if (globalThis.navigator?.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
  } catch {
    // Some browsers expose the API but deny writes.
  }
  if (!globalThis.document?.body || !document.execCommand) return false;
  const previous = document.activeElement;
  const input = document.createElement('textarea');
  try {
    input.value = text;
    input.readOnly = true;
    input.style.cssText = 'position:fixed;inset:0 auto auto 0;opacity:0;pointer-events:none';
    // Outside a modal dialog, the page is inert and cannot receive focus.
    (previous?.closest?.('dialog[open]') ?? document.body).append(input);
    input.focus({ preventScroll: true });
    input.select();
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    input.remove();
    if (previous && 'focus' in previous && typeof previous.focus === 'function')
      previous.focus({ preventScroll: true });
  }
}

export function taskPath(tree, key) {
  const result = [],
    seen = new Set();
  let node = tree.nodes.get(key);
  while (node && !seen.has(node.key)) {
    seen.add(node.key);
    result.unshift(node);
    node = tree.nodes.get(node.parentKey);
  }
  return result;
}
export function taskRoot(tree, key) {
  return taskPath(tree, key)[0];
}
export function isInBranch(tree, key, ancestor) {
  return taskPath(tree, key).some((n) => n.key === ancestor);
}
export function taskColumns(tree, focusKey, selectedKey, visible) {
  const focus = tree.nodes.get(focusKey);
  if (!focus) return [];
  const path = taskPath(tree, selectedKey),
    start = path.findIndex((n) => n.key === focusKey);
  if (start < 0)
    return [
      { parent: focus, children: focus.children.filter((n) => !visible || visible.has(n.key)) },
    ];
  // Slide the visible window as selection goes deeper; keep the ancestor path.
  const offset = Math.max(start, path.length - 4),
    parents = path.slice(offset, offset + 3),
    result = [];
  if (!parents.length) parents.push(focus);
  for (const parent of parents) {
    result.push({
      parent,
      children: parent.children.filter((n) => !visible || visible.has(n.key)),
    });
    if (!parent.children.length) break;
  }
  return result;
}
export function outlineRows(tree, focusKey, collapsed = new Set(), visible) {
  const rows = [],
    seen = new Set();
  const visit = (n, depth) => {
    if (!n || seen.has(n.key) || (visible && !visible.has(n.key))) return;
    seen.add(n.key);
    rows.push({ node: n, depth });
    if (!collapsed.has(n.key)) for (const child of n.children) visit(child, depth + 1);
  };
  visit(tree.nodes.get(focusKey), 0);
  return rows;
}

export function buildContinuationDraft(node, tree) {
  const parent = node.parentKey ? tree.nodes.get(node.parentKey) : undefined;
  const canAttach =
    parent?.session?.id &&
    parent.session.status !== 'closed' &&
    parent.task?.state !== 'cancelled' &&
    parent.record?.goalState !== 'cancelled' &&
    !['archived', 'closed', 'cancelled'].includes(parent.record?.presentation?.state) &&
    !parent.anomaly;
  const title =
    node.title || node.task?.title || node.record?.title || node.session?.title || '未命名任务';
  const ids = nodeIdentifiers(node);
  return {
    parentNode: canAttach ? parent : undefined,
    workspace:
      node.record?.workspace || node.session?.workspace || node.task?.workspace || node.workspace,
    agent: node.agent || node.session?.agent || node.task?.agent || node.record?.agent,
    objective: `延续原任务「${title}」（${ids.summary}）的已有产出与历史报告，请先读取相关报告与目录现状，继续完成以下要求：\n`,
    title,
  };
}
