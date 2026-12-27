const priority = { approval: 0, question: 1, review: 2 };

export function collectAttentionItems(state) {
  const sessions = new Map((state.sessions ?? []).map((s) => [s.id, s]));
  const tasks = state.tasks ?? [];
  const bySession = new Map(tasks.filter((t) => t.sessionId).map((t) => [t.sessionId, t]));
  function item(task, request) {
    const sessionId = request?.sessionId ?? task?.sessionId;
    const session = sessions.get(sessionId);
    return {
      id: request?.id ?? task.id,
      kind: request?.kind ?? 'review',
      sessionId,
      taskId: task?.id ?? session?.taskId,
      title: task?.title || session?.title || request?.title || sessionId,
      agent: session?.agent ?? task?.agent,
      workspace: session?.workspace ?? task?.workspace,
      expiresAt: request?.expiresAt,
      riskLevel: request?.approvalRisk?.level ?? 'unknown',
      request,
      task,
    };
  }
  const items = (state.interactions ?? [])
    .filter((r) => r.kind === 'approval' || r.kind === 'question')
    .map((r) => item(bySession.get(r.sessionId), r));
  for (const task of tasks) {
    if (
      !task.parentId &&
      task.state === 'completed' &&
      (!task.userAcceptance || task.userAcceptance.revision !== task.revision)
    )
      items.push(item(task));
  }
  return items.sort(
    (a, b) =>
      priority[a.kind] - priority[b.kind] ||
      (a.kind === 'review'
        ? b.task.updatedAt - a.task.updatedAt
        : (a.expiresAt ?? Infinity) - (b.expiresAt ?? Infinity) ||
          a.request.createdAt - b.request.createdAt),
  );
}

export function nextDrawerIndex(items, currentIndex, delta) {
  const n = items.length;
  if (!n) return -1;
  if (currentIndex < 0) return delta < 0 ? n - 1 : 0;
  return (((currentIndex + delta) % n) + n) % n;
}

export function handleDrawerKey(event, context) {
  const { target, key } = event;
  if (
    event.defaultPrevented ||
    event.isComposing ||
    event.metaKey ||
    event.ctrlKey ||
    event.altKey ||
    ['INPUT', 'TEXTAREA', 'SELECT'].includes(target?.tagName) ||
    target?.isContentEditable ||
    target?.closest?.('[contenteditable="true"]') ||
    globalThis.document?.querySelector('dialog[open]')
  )
    return false;
  const { items, currentIndex } = context;
  const item = items[currentIndex];
  const action = key.toLowerCase();
  if (key === 'Escape') context.close();
  else if (!item) return false;
  else if (['j', 'k', 'arrowdown', 'arrowup'].includes(action)) {
    const delta = action === 'j' || action === 'arrowdown' ? 1 : -1;
    context.select(nextDrawerIndex(items, currentIndex, delta));
  } else if (key === 'Enter') {
    // Preserve native activation of focused controls, including high-risk confirmation.
    if (target?.closest?.('button, summary, a')) return false;
    context.jump(item);
  } else if (item.kind === 'approval' && (action === 'a' || action === 'd')) {
    if (event.repeat) return false;
    if (action === 'd') context.deny(item);
    else if (item.riskLevel === 'high') context.focusAllow(item);
    else context.allow(item);
  } else return false;
  event.preventDefault?.();
  return true;
}
