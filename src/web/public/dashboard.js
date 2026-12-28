import { collectLiveOpsSessions, formatElapsed } from './workbench-extras.js';
import { syncTextareaHeight } from './composer-enhancements.js';
import { confirmAction } from './action-dialog.js';
import {
  appendContextBar,
  awaitingUserReview,
  byProgress,
  compareCreated,
  isArchived,
} from './work-navigation.js';
import {
  appendMatch,
  compareMatches,
  createHistorySearch,
  idMatchGroup,
} from './history-search.js';
import {
  createWorkbench,
  setupCreation,
  taskDisplayState,
  executionIssue,
  taskDisplayLabel,
  taskStatusLabels,
  taskStatusDetail,
} from './workbench.js';
import { showAgentRelay } from './agent-relay.js';
import { preserveConversationScroll } from './transcript-scroll.js';
import { renderMarkdown } from './markdown.js';

export function rawToolText(value) {
  if (value === undefined) return '';
  if (typeof value === 'string') return value;
  return JSON.stringify(value, null, 2) ?? String(value);
}
function jsonToolText(value) {
  const raw = rawToolText(value);
  try {
    return JSON.stringify(JSON.parse(raw), null, 2);
  } catch {
    return raw;
  }
}
export function readableToolOutput(value) {
  const raw = rawToolText(value);
  try {
    const parsed = JSON.parse(raw);
    const blocks = Array.isArray(parsed) ? parsed : parsed?.content;
    const textOnly =
      Array.isArray(blocks) &&
      blocks.length &&
      blocks.every(
        (block) =>
          block?.type === 'text' &&
          typeof block.text === 'string' &&
          Object.keys(block).every((key) => ['type', 'text'].includes(key)),
      );
    const plainEnvelope =
      Array.isArray(parsed) ||
      Object.keys(parsed || {}).every((key) => ['content', 'isError'].includes(key));
    if (textOnly && plainEnvelope)
      return (
        (parsed.isError ? '工具返回错误。\n\n' : '') +
        blocks.map((block) => jsonToolText(block.text)).join('\n\n')
      );
    return JSON.stringify(parsed, null, 2);
  } catch {
    return raw;
  }
}
let toolDialogSequence = 0;
export function showToolDetail(tool, { isCurrent = () => true, returnFocus } = {}) {
  const make = (tag, cls, text) => {
    const element = document.createElement(tag);
    if (cls) element.className = cls;
    if (text !== undefined) element.textContent = text;
    return element;
  };
  const restore = preserveConversationScroll(document.getElementById('messages'));
  const dialog = make('dialog', 'tool-output-dialog'),
    header = make('div', 'tool-output-header'),
    heading = make('div');
  const title = make('h2', '', tool.name || '工具调用详情');
  title.id = 'tool-output-title-' + ++toolDialogSequence;
  dialog.setAttribute('aria-labelledby', title.id);
  const statuses = {
    completed: '调用已结束',
    running: '调用进行中',
    waiting: '等待确认',
    waiting_answer: '待回答',
    failed: '调用失败',
    interrupted: '调用已中断',
    blocked: '未执行',
    unknown: '结果未确认',
  };
  const facts = [
    statuses[tool.status] || tool.status,
    tool.durationMs === undefined
      ? ''
      : tool.durationMs < 1000
        ? Math.round(tool.durationMs) + ' ms'
        : (tool.durationMs / 1000).toFixed(1) + ' 秒',
    tool.exitCode === undefined ? '' : '退出码 ' + tool.exitCode,
  ].filter(Boolean);
  heading.append(title, make('p', 'footnote', facts.join(' · ')));
  const close = make('button', '', '关闭');
  close.type = 'button';
  close.onclick = () => dialog.close();
  header.append(heading, close);
  const actions = make('div', 'tool-output-actions'),
    toggle = make('button', '', '查看原始输出'),
    copy = make('button', '', '复制当前内容');
  toggle.type = copy.type = 'button';
  actions.append(toggle, copy);
  const body = make('div', 'tool-output-body'),
    input = make('details', 'tool-output-input');
  input.append(
    make('summary', '', '调用内容'),
    make('pre', '', jsonToolText(tool.input) || '未记录输入'),
  );
  const section = make('section', 'tool-output-section'),
    output = make('pre', 'tool-output-content'),
    note = make('p', 'tool-output-note');
  note.setAttribute('role', 'status');
  const raw = rawToolText(tool.output),
    formatted = readableToolOutput(tool.output);
  let original = false;
  output.textContent = raw ? formatted : '尚未记录执行结果。工具返回后可重新打开查看。';
  input.open = !raw;
  copy.disabled = !raw;
  toggle.disabled = !raw || raw === formatted;
  toggle.onclick = () => {
    original = !original;
    output.textContent = original ? raw : formatted;
    output.scrollTop = 0;
    toggle.textContent = original ? '格式化阅读' : '查看原始输出';
  };
  copy.onclick = async () => {
    try {
      await navigator.clipboard.writeText(output.textContent);
      note.textContent = '当前内容已复制。';
    } catch {
      const range = document.createRange();
      range.selectNodeContents(output);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      note.textContent = '已选中内容，可用复制快捷键复制。';
    }
  };
  section.append(make('h3', '', '执行结果'), output);
  body.append(input, section);
  dialog.append(header, actions, body, note);
  document.body.append(dialog);
  dialog.addEventListener(
    'close',
    () => {
      dialog.remove();
      if (isCurrent()) {
        restore();
        const target = returnFocus?.();
        target?.focus({ preventScroll: true });
        target?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
      }
    },
    { once: true },
  );
  dialog.showModal();
  return dialog;
}
function formatDocumentSize(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes < 0) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}
export function showReportDocument(doc, { onFileLink, onDownload, loadMedia, line } = {}) {
  const element = (tag, text, className) => {
    const e = document.createElement(tag);
    if (className) e.className = className;
    if (text !== undefined) e.textContent = text;
    return e;
  };
  const kind = doc.kind || 'text';
  const dialog = element('dialog', undefined, 'handoff-document'),
    actions = element('div', undefined, 'dialog-actions'),
    feedback = element('p', '', 'form-error'),
    close = element('button', '关闭'),
    controller = new AbortController(),
    objectUrls = [];
  feedback.hidden = true;
  close.type = 'button';
  close.onclick = () => dialog.close();
  const isMarkdown = /\.(?:md|markdown)$/i.test(doc.filename || '');
  const download = element(
    'button',
    onDownload
      ? doc.downloadable === false
        ? '超过网页下载上限'
        : '下载文件'
      : isMarkdown
        ? '下载 Markdown'
        : '下载文件',
  );
  download.type = 'button';
  if (onDownload) {
    download.disabled = doc.downloadable === false;
    download.onclick = async () => {
      if (download.disabled) return;
      const original = download.textContent;
      download.disabled = true;
      download.textContent = '下载中…';
      feedback.hidden = true;
      try {
        await onDownload(controller.signal);
      } catch (error) {
        if (error?.name !== 'AbortError') {
          feedback.textContent = error?.message || '下载失败，请稍后重试。';
          feedback.hidden = false;
        }
      } finally {
        download.disabled = doc.downloadable === false;
        download.textContent = original;
      }
    };
  } else {
    download.onclick = () => {
      const url = URL.createObjectURL(
          new Blob([doc.content ?? ''], {
            type: isMarkdown ? 'text/markdown;charset=utf-8' : 'text/plain;charset=utf-8',
          }),
        ),
        a = element('a');
      a.href = url;
      a.download = doc.filename;
      a.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    };
  }

  let content;
  let targetLineNode;
  let activeMedia;
  if (kind === 'text') {
    if (isMarkdown) {
      content = element('div');
      renderMarkdown(content, doc.content ?? '', { onFileLink });
    } else {
      content = element('pre', undefined, 'document-code');
      const source = String(doc.content ?? '');
      const lines = line ? source.split('\n') : null;
      if (
        lines &&
        Number.isInteger(line) &&
        line >= 1 &&
        line <= lines.length &&
        lines.length <= 10000
      ) {
        const fragment = document.createDocumentFragment();
        lines.forEach((text, index) => {
          const span = element('span', text, 'document-line');
          if (index + 1 === line) {
            span.classList.add('is-target');
            targetLineNode = span;
          }
          fragment.append(span);
        });
        content.append(fragment);
      } else {
        content.textContent = source;
      }
    }
  } else if (['image', 'video', 'audio'].includes(kind)) {
    content = element('div', undefined, 'document-media');
    const status = element('p', '正在加载预览…', 'muted');
    content.append(status);
    if (typeof loadMedia === 'function') {
      void Promise.resolve(loadMedia(controller.signal))
        .then((blob) => {
          if (controller.signal.aborted || !dialog.isConnected) return;
          const url = URL.createObjectURL(blob);
          objectUrls.push(url);
          let media;
          if (kind === 'image') {
            media = element('img', undefined, 'document-media-image');
            media.alt = doc.filename || '图片预览';
            media.src = url;
          } else if (kind === 'video') {
            media = element('video', undefined, 'document-media-video');
            media.controls = true;
            media.preload = 'metadata';
            media.src = url;
          } else {
            media = element('audio', undefined, 'document-media-audio');
            media.controls = true;
            media.src = url;
          }
          activeMedia = media;
          content.replaceChildren(media);
        })
        .catch((error) => {
          if (controller.signal.aborted || !dialog.isConnected) return;
          content.replaceChildren(
            element('p', `预览加载失败：${error?.message || '请改用下载查看。'}`, 'form-error'),
          );
        });
    }
  } else {
    content = element('div', undefined, 'document-download-card');
    content.append(
      element('p', doc.reason || '该文件不支持直接文本预览，可下载查看。'),
      ...(doc.size !== undefined
        ? [element('p', `文件大小：${formatDocumentSize(doc.size)}`, 'muted')]
        : []),
    );
  }

  const children = [element('h2', doc.filename)];
  if (doc.path || doc.source || doc.size !== undefined) {
    const meta = element('div', undefined, 'document-meta');
    const sourceLabels = {
      workspace: '工作目录',
      'session-reference': '会话外部引用',
      attachment: '会话附件',
    };
    if (doc.source && sourceLabels[doc.source])
      meta.append(element('span', sourceLabels[doc.source], 'document-badge'));
    if (doc.size !== undefined)
      meta.append(element('span', formatDocumentSize(doc.size), 'document-size'));
    if (doc.path) {
      const displayPath = doc.path + (line ? `:${line}` : '');
      const pathNode = element('code', displayPath, 'document-path');
      pathNode.title = displayPath;
      meta.append(pathNode);
      if (navigator.clipboard?.writeText) {
        const copy = element('button', '复制路径', 'document-copy');
        copy.type = 'button';
        copy.onclick = async () => {
          try {
            await navigator.clipboard.writeText(doc.path);
            copy.textContent = '已复制';
            setTimeout(() => {
              if (copy.isConnected) copy.textContent = '复制路径';
            }, 1500);
          } catch {
            copy.textContent = '复制失败';
          }
        };
        meta.append(copy);
      }
    }
    children.push(meta);
  }
  actions.append(download, close);
  children.push(content, feedback, actions);
  dialog.append(...children);
  document.body.append(dialog);
  dialog.addEventListener(
    'close',
    () => {
      controller.abort();
      if (activeMedia && typeof activeMedia.pause === 'function') {
        activeMedia.pause();
        activeMedia.removeAttribute('src');
      }
      for (const url of objectUrls) URL.revokeObjectURL(url);
      dialog.remove();
    },
    { once: true },
  );
  dialog.showModal();
  if (targetLineNode) targetLineNode.scrollIntoView({ block: 'center', behavior: 'instant' });
}
// Keep explicitly confirmed decisions in this page only while an older server
// is still running. Never infer acceptance from a report or from browser storage.
function deliveryKey(task) {
  return JSON.stringify([task.id, task.sessionId, task.revision, task.title, task.result]);
}
export function reviewBlocker(n, interactions = []) {
  const { task, session } = n;
  if (!session || !task?.result || !task.revision || session.id !== task.sessionId)
    return '交付信息不完整，请核对任务记录。';
  if (session.status === 'waiting' || interactions.some((i) => i.sessionId === session.id))
    return '请先处理审批或回答问题，再验收交付。';
  if (session.status === 'detached') return '请先从原生终端交回任务，再验收交付。';
  if (session.status === 'running' || session.operation) return '当前操作结束后即可验收交付。';
  if (task.heldJobs) return '请先核对暂存工作，再验收交付。';
  if (n.record?.presentation && n.record.presentation.action !== 'review')
    return n.record.presentation.detail || '暂时无法验收。';
  return '';
}
export function pendingReviews() {
  const decisions = new Map();
  return {
    confirm(task) {
      decisions.set(task.id, deliveryKey(task));
    },
    has: (id) => decisions.has(id),
    cancel: (id) => decisions.delete(id),
    clear: () => decisions.clear(),
    sync(tree, state, submit) {
      if (!decisions.size) return;
      const nodes = new Map([...tree.nodes.values()].map((n) => [n.task?.id, n]));
      for (const [id, key] of decisions) {
        const n = nodes.get(id);
        if (
          !awaitingUserReview(n?.task) ||
          key !== deliveryKey(n.task) ||
          reviewBlocker(n, state.interactions)
        ) {
          decisions.delete(id);
        } else if (state.rootTaskAcceptance) {
          // A failed or uncertain POST must not be replayed on the next poll.
          decisions.delete(id);
          submit(n.task);
        }
      }
    },
  };
}
function requestLabel(requests) {
  const approvals = requests.filter((r) => r.kind === 'approval').length,
    questions = requests.length - approvals;
  return [approvals ? `待审批 ${approvals}` : '', questions ? `待回答 ${questions}` : '']
    .filter(Boolean)
    .join(' · ');
}
// Roll up blocked reviews for navigation, but keep each retry with its direct parent.
export function acceptanceRetries(tree, n) {
  const groups = new Map();
  for (const child of tree.nodes.values()) {
    const t = child.task,
      a = t?.acceptance;
    if (
      !t?.parentId ||
      (child.record?.presentation && child.record.presentation.action !== 'retryReview') ||
      t.state !== 'review' ||
      a?.state !== 'blocked' ||
      a.retryable !== false ||
      !a.jobId ||
      a.revision !== t.revision ||
      t.rootId !== n.task?.rootId ||
      !taskPath(tree, child.key).includes(n)
    )
      continue;
    const parent = tree.nodes.get(child.parentKey);
    if (parent?.task?.id !== t.parentId || !parent.session) continue;
    const group = groups.get(parent) ?? { parent, children: [], items: [] };
    group.children.push(child);
    group.items.push({ id: t.id, revision: t.revision, jobId: a.jobId });
    groups.set(parent, group);
  }
  return [...groups.values()];
}
export function taskInbox(tree, interactions = [], now = Date.now()) {
  const pending = new Map();
  const sessions = new Map();
  for (const n of tree.nodes.values()) if (n.session) sessions.set(n.session.id, n);
  for (const r of interactions) {
    if (Number.isFinite(r.expiresAt) && r.expiresAt <= now) continue;
    const n = sessions.get(r.sessionId);
    if (
      !n ||
      isArchived(n) ||
      n.record?.presentation?.state === 'completed' ||
      n.session.status === 'detached'
    )
      continue;
    const entry = pending.get(n.key) || {
      node: n,
      requests: [],
      deadline: Infinity,
      createdAt: Infinity,
    };
    entry.requests.push(r);
    entry.deadline = Math.min(entry.deadline, r.expiresAt || Infinity);
    entry.createdAt = Math.min(entry.createdAt, r.createdAt || now);
    pending.set(n.key, entry);
  }
  const attention = [...pending.values()]
    .sort(
      (a, b) =>
        a.deadline - b.deadline ||
        a.createdAt - b.createdAt ||
        a.node.key.localeCompare(b.node.key),
    )
    .map((e) => ({ ...e, label: requestLabel(e.requests), tab: 'records' }));
  // Roll up live requests for each ancestor, without turning the ancestors
  // themselves into additional inbox items or forwarding an answer to them.
  const branches = new Map();
  for (const entry of attention) {
    const source = entry.node;
    for (const node of taskPath(tree, source.key)) {
      if (node !== source && (!source.task || node.task?.rootId !== source.task.rootId)) continue;
      const branch = branches.get(node.key) ?? { sources: [], requests: [] };
      branch.sources.push(entry);
      branch.requests.push(...entry.requests);
      branches.set(node.key, branch);
    }
  }
  for (const branch of branches.values()) branch.label = requestLabel(branch.requests);
  const preparation = [];
  for (const n of tree.nodes.values()) {
    const p = n.record?.presentation;
    if (n.task?.state === 'cancelled' || n.record?.goalState === 'cancelled') continue;
    if (!pending.has(n.key) && (!p || p.state === 'pending')) {
      const issue = executionIssue(n);
      if (issue) {
        attention.push({ node: n, label: issue, tab: 'conversation' });
        continue;
      }
    }
    if (p && !pending.has(n.key) && n.session) {
      // Older servers send a warning without a projected task state.
      if (!p.state && p.warning && !p.warning.extended && n.session.status === 'running') {
        attention.push({ node: n, label: taskStatusDetail(n), tab: 'conversation' });
      } else if (p.action && p.action !== 'request') {
        attention.push({
          node: n,
          label: p.action === 'review' ? '待用户验收' : p.detail,
          tab: ['held', 'review', 'retryReview'].includes(p.action) ? 'results' : 'conversation',
        });
      } else if (p.state === 'ready')
        preparation.push({ node: n, label: '待补充目标', tab: 'conversation' });
      continue;
    }
    if (
      !pending.has(n.key) &&
      n.session?.status === 'idle' &&
      n.task?.state === 'review' &&
      n.task.acceptance?.state === 'blocked' &&
      n.task.acceptance.retryable === false
    ) {
      attention.push({ node: n, label: '子任务验收受阻', tab: 'results' });
      continue;
    }
    if (!pending.has(n.key) && n.session && awaitingUserReview(n.task)) {
      if (!reviewBlocker(n, interactions))
        attention.push({
          node: n,
          label: n.pendingReview ? '等待提交验收' : '待你验收',
          tab: 'results',
        });
      continue;
    }
    if (
      pending.has(n.key) ||
      !n.session ||
      n.session.status !== 'idle' ||
      n.session.operation ||
      ['cancelled', 'completed', 'paused'].includes(n.task?.state)
    )
      continue;
    if (n.session.pendingInitialTask)
      preparation.push({ node: n, label: '待初始化 · 确认并开始', tab: 'conversation' });
    else if (
      !n.record?.objective?.trim() &&
      !n.session.nativeId &&
      (n.task || n.session.creationKey)
    )
      preparation.push({ node: n, label: '待补充目标', tab: 'conversation' });
  }
  const recent = [...tree.nodes.values()]
    .filter((n) => n.session?.status !== 'closed' && n.task?.state !== 'cancelled')
    .sort(byProgress);
  preparation.sort((a, b) => byProgress(a.node, b.node));
  return { attention, preparation, recent, branches };
}
import {
  appendNodeId,
  shortId,
  buildContinuationDraft,
  taskPath,
  taskRoot,
  isInBranch,
  taskColumns,
  outlineRows,
} from './task-structure.js';
const $ = (id) => document.getElementById(id);
const platforms = {
  local: '本地',
  lark: '飞书',
  wechat: '微信',
  wecom: '企业微信',
  dingtalk: '钉钉',
};
const el = (tag, cls, text) => {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined) n.textContent = text;
  return n;
};
const button = (text, fn, cls = '') => {
  const b = el('button', cls, text);
  b.type = 'button';
  b.onclick = fn;
  return b;
};
const field = (label, value) => {
  const row = el('div', 'detail-field');
  row.append(el('dt', '', label), el('dd', '', value || '—'));
  return row;
};
const parentSessionId = (s) => s.parentSessionId ?? s.topicParentId;
const sameScope = (a, b) =>
  ['platform', 'account', 'conversation', 'sender'].every((k) => a.route[k] === b.route[k]);
export const sessionDisplayTitle = (s) =>
  !s.titleRevision && /^【tab-ai (?:话题交付摘要|话题阶段汇报)/.test(s.title || '')
    ? '群主任务'
    : s.title || `${s.agent} 任务`;

// A read-only navigation projection: a task and its session share one node.
export function buildSessionTree(state) {
  const sessions = new Map((state.sessions || []).map((s) => [s.id, s]));
  const bound = new Set(),
    nodes = new Map();
  const byTask = new Map((state.tasks || []).map((t) => [t.id, t])),
    taskKey = (t) => (t.originSession ? `session:${t.sessionId}` : `task:${t.id}`);
  for (const task of state.tasks || []) {
    if (task.sessionId) bound.add(task.sessionId);
    const session = sessions.get(task.sessionId),
      key = taskKey(task);
    const parentKey = task.parentId
      ? byTask.has(task.parentId)
        ? taskKey(byTask.get(task.parentId))
        : `task:${task.parentId}`
      : undefined;
    nodes.set(key, {
      key,
      task,
      session,
      title: task.title,
      route: task.route,
      agent: task.agent,
      updatedAt: Math.max(task.updatedAt || 0, session?.updatedAt || 0),
      parentKey,
      children: [],
    });
  }
  for (const session of sessions.values())
    if (!bound.has(session.id)) {
      const key = `session:${session.id}`;
      const parent = parentSessionId(session),
        target = parent && sessions.get(parent);
      const valid =
        target &&
        (!target.taskId || byTask.get(target.taskId)?.originSession) &&
        sameScope(session, target);
      nodes.set(key, {
        key,
        session,
        title: sessionDisplayTitle(session),
        route: session.route,
        agent: session.agent,
        updatedAt: session.updatedAt || 0,
        parentKey: valid ? `session:${parent}` : undefined,
        anomaly: !!parent && !valid,
        children: [],
      });
    }
  // Keep orphaned and cyclic records inspectable, without inventing ancestry.
  for (const n of nodes.values()) {
    let parent = n.parentKey;
    const seen = new Set([n.key]);
    while (parent) {
      if (seen.has(parent) || !nodes.has(parent)) {
        n.anomaly = true;
        n.parentKey = undefined;
        break;
      }
      seen.add(parent);
      parent = nodes.get(parent).parentKey;
    }
  }
  const roots = [];
  for (const n of nodes.values()) {
    if (n.parentKey) nodes.get(n.parentKey).children.push(n);
    else roots.push(n);
  }
  const sort = (items) => {
    items.sort(
      items === roots
        ? (a, b) => b.updatedAt - a.updatedAt || a.key.localeCompare(b.key)
        : compareCreated,
    );
    for (const n of items) sort(n.children);
  };
  sort(roots);
  return { nodes, roots };
}
export function filterSessionTree(
  tree,
  { query = '', kind = '', bot = '', status = '', displayState = '', hits } = {},
) {
  const visible = new Set(),
    matches = new Set();
  query = query.trim().toLowerCase();
  for (const n of tree.nodes.values()) {
    if ((kind === 'plain' && n.task) || (kind === 'tasks' && !n.task)) continue;
    if (bot && n.route.account !== bot) continue;
    if (displayState && n.displayState !== displayState) continue;
    if (
      status &&
      (status.startsWith('task:')
        ? n.task?.state !== status.slice(5)
        : n.session?.status !== status)
    )
      continue;
    if (
      query &&
      !hits?.has(n.key) &&
      idMatchGroup(n, query) === undefined &&
      !`${n.title} ${taskPath(tree, n.key)
        .map((p) => p.title)
        .join(
          ' / ',
        )} ${n.agent} ${n.record?.workspace || n.session?.workspace || ''} ${n.route?.account || ''} ${n.route?.platform || ''} ${n.record?.objective || n.task?.objective || n.session?.topicObjective || ''}`
        .toLowerCase()
        .includes(query)
    )
      continue;
    matches.add(n.key);
    let p = n;
    while (p && !visible.has(p.key)) {
      visible.add(p.key);
      p = tree.nodes.get(p.parentKey);
    }
  }
  return { visible, matches };
}

// LAN HTTP pages have getRandomValues but may not expose randomUUID.
export function taskCreationKey() {
  const crypto = globalThis.crypto;
  if (crypto?.randomUUID) return crypto.randomUUID();
  if (!crypto?.getRandomValues)
    throw Error('浏览器无法生成任务编号，请更换浏览器或使用 HTTPS 后重试。');
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  bytes[6] = (bytes[6] & 15) | 64;
  bytes[8] = (bytes[8] & 63) | 128;
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function setupClientLink(link, daily, browser = window) {
  const target = daily ? '/' : '/work';
  link.href = target;
  link.querySelector('span').textContent = daily ? 'Console' : 'Workbench';
  link.title = daily ? '新标签页打开管理页' : '新标签页打开工作台';
  // An ordinary noopener tab starts with empty sessionStorage. Bootstrap a
  // same-origin blank tab, sever its opener before navigation, and keep the
  // dashboard credential out of URLs, localStorage and cross-tab messages.
  link.addEventListener('click', (e) => {
    if (e.defaultPrevented || link.origin !== browser.location.origin || link.pathname !== target)
      return;
    const tab = browser.open('about:blank', '_blank');
    if (!tab) return;
    tab.opener = null;
    tab.location.replace(link.href);
    e.preventDefault();
  });
}

const recordsLabel = '审批与记录';
export function taskTabs(daily) {
  return [
    ...(daily
      ? [
          ['conversation', '进展'],
          ['details', '任务详情'],
          ['structure', '子任务'],
          ['results', '交付物'],
        ]
      : [
          ['structure', '任务结构'],
          ['conversation', '对话'],
          ['results', '交付与经验'],
        ]),
    ['todos', 'Agent 待办'],
    ['records', recordsLabel],
    ['stages', 'Agent 接力'],
  ];
}

const pages = ['overview', 'agents', 'bots', 'analytics'];
export function dashboardView(pathname, params) {
  const requested = params.get('view') || (pathname === '/analytics' ? 'analytics' : 'tasks');
  return pages.includes(requested) ? requested : 'tasks';
}

export function createConsole({
  api,
  apiBlob,
  triggerBlobDownload,
  restoreSelection,
  refresh,
  selectSession,
  showError,
  onPinWatch,
  openInbox,
  unread,
}) {
  const daily = location.pathname === '/work';
  const tabs = taskTabs(daily);
  const pending = pendingReviews(),
    submitting = new Set();
  const initial = new URLSearchParams(location.search),
    treeMode = (value) => (['outline', 'columns'].includes(value) ? value : 'flow'),
    normalizeTab = (value) => {
      if (value === 'children') return 'structure';
      return tabs.some(([key]) => key === value) ? value : tabs[0][0];
    };
  let state,
    inbox,
    tree = { nodes: new Map(), roots: [] },
    view = dashboardView(location.pathname, initial),
    selectedKey = initial.get('node') || '',
    focusKey = initial.get('focus') || '',
    tab = normalizeTab(initial.get('tab')),
    mode = treeMode(initial.get('tree'));
  let analyticsUI,
    analyticsLoading = false;
  async function syncAnalytics() {
    if (view !== 'analytics') {
      analyticsUI?.deactivate();
      return;
    }
    if (analyticsLoading) return;
    if (!analyticsUI) {
      analyticsLoading = true;
      try {
        const { createUsageAnalytics } = await import('./usage-analytics.js');
        analyticsUI = createUsageAnalytics({
          api,
          apiBlob,
          triggerBlobDownload,
          openSession: selectSession,
          showError,
        });
      } catch (error) {
        showError(error);
        return;
      } finally {
        analyticsLoading = false;
      }
    }
    if (view === 'analytics') await analyticsUI.activate();
  }
  let pendingKey = '',
    query = '',
    botFilter = '',
    statusFilter = '',
    treeSignature = '',
    detailSignature = '',
    overviewSignature = '',
    handoffCache,
    botSignature = '',
    agentSignature = '';
  let listScope = 'all';
  try {
    if (localStorage.getItem('tab-ai-task-list-scope') === 'roots') listScope = 'roots';
  } catch {}
  const collapsed = new Set(),
    run = (fn) => async () => {
      try {
        await fn();
        $('error').hidden = true;
      } catch (e) {
        showError(e);
      }
    };
  setupClientLink($('switch-client'), daily);
  for (const b of $('navigation').children) b.onclick = () => show(b.dataset.view);
  const filters = $('session-filters'),
    search = el('input'),
    bot = el('select'),
    status = el('select');
  search.type = 'search';
  search.placeholder = '搜任务目标或对话内容';
  search.maxLength = 4096;
  search.title = '输入一句话描述任务目标，也可搜索对话、名称或编号，含历史会话';
  search.setAttribute('aria-label', '搜索任务');
  bot.setAttribute('aria-label', '按 BOT 筛选');
  status.setAttribute('aria-label', '按状态筛选');
  status.append(
    new Option('全部状态', ''),
    ...Object.entries(taskStatusLabels).map(([key, label]) => new Option(label, key)),
  );
  const historySearch = createHistorySearch(api, () => {
    treeSignature = detailSignature = '';
    search.setAttribute('aria-busy', String(historySearch.pending));
    render();
  });
  search.oninput = (event) => {
    query = search.value.trim();
    historySearch.update(query, event?.isComposing);
  };
  search.oncompositionend = () => search.oninput();
  const renameDialog = $('rename-dialog'),
    renameTitle = $('rename-title'),
    renameError = $('rename-error'),
    renameSave = $('rename-save');
  $('rename-cancel').onclick = () => renameDialog.close();
  renameDialog.oncancel = (event) => {
    if (renameTitle.readOnly) event.preventDefault();
  };
  $('task-rename').onclick = () => {
    const { key, title: expectedTitle } = tree.nodes.get(selectedKey);
    renameTitle.value = expectedTitle;
    renameError.hidden = true;
    renameTitle.oninput = () => {
      renameError.hidden = true;
      renameSave.disabled = !renameTitle.value.trim() || renameTitle.value.trim() === expectedTitle;
    };
    renameTitle.oninput();
    $('rename-form').onsubmit = async (event) => {
      event.preventDefault();
      if (renameSave.disabled) return;
      const title = renameTitle.value.trim().replace(/\s+/gu, ' ');
      try {
        if ([...title].length > 60) throw Error('任务标题最多 60 个字。');
        renameTitle.readOnly = renameSave.disabled = $('rename-cancel').disabled = true;
        await api('/task-nodes/' + key + '/rename', { title, expectedTitle });
        renameDialog.close();
        await refresh();
        if (query) historySearch.update(query);
      } catch (error) {
        renameError.textContent = error.message;
        renameError.hidden = false;
      } finally {
        renameTitle.readOnly = renameSave.disabled = $('rename-cancel').disabled = false;
      }
    };
    renameDialog.showModal();
    renameTitle.select();
  };
  bot.onchange = () => {
    botFilter = bot.value;
    render();
  };
  status.onchange = () => {
    statusFilter = status.value;
    render();
  };
  const selects = el('div', 'filter-selects');
  selects.append(bot, status);
  filters.append(search, selects);
  const scopeSwitch = el('div', 'task-list-scope');
  scopeSwitch.setAttribute('role', 'group');
  scopeSwitch.setAttribute('aria-label', '展示范围');
  for (const [value, label] of [
    ['roots', '顶层任务'],
    ['all', '全部任务'],
  ]) {
    const b = button(label, () => {
      listScope = value;
      try {
        localStorage.setItem('tab-ai-task-list-scope', value);
      } catch {}
      treeSignature = '';
      render();
    });
    b.dataset.scope = value;
    scopeSwitch.append(b);
  }
  filters.prepend(el('p', 'task-scope-label', '展示范围'), scopeSwitch);
  $('new').onclick = () => openTaskForm();
  $('empty-new').onclick = () => openTaskForm();
  $('overview-create-task').onclick = () => openTaskForm();
  $('task-cancel-form').onclick = () => $('task-dialog').close();
  $('bot-cancel-form').onclick = () => $('bot-dialog').close();
  $('confirm-no').onclick = () => $('confirm-dialog').close();
  $('toggle-browser').onclick = () => {
    const closed = $('session-browser').classList.toggle('narrow-collapsed');
    $('toggle-browser').setAttribute('aria-expanded', String(!closed));
  };
  for (const [key, label] of tabs) {
    const b = button(label, () => {
      tab = key;
      remember(true);
      render();
      if (['conversation', 'records', 'todos'].includes(key)) void refresh();
    });
    b.dataset.tab = key;
    $('task-tabs').append(b);
  }
  const work = daily
    ? createWorkbench({
        onPinWatch,
        unread,
        showError,
        api,
        refresh,
        selectSession,
        taskCreationKey,
        sessionDisplayTitle,
        platforms,
        current: () => state,
        search,
        historySearch,
        filters,
        buttons: { el, button, field },
        clearFilters: () => {
          botFilter = bot.value = statusFilter = status.value = search.value = '';
          search.oninput();
        },
        choose: (n) => {
          if (
            n.record?.presentation?.action === 'held' ||
            n.record?.presentation?.action === 'retryReview' ||
            (awaitingUserReview(n.task) && !reviewBlocker(n, state.interactions))
          )
            selectSession(n.session?.id, n.task.id, { tab: 'results', focus: focusKey });
          else choose(n, true);
        },
      })
    : null;
  let createContinuation = work?.create;
  const continueButton = $('continue-from-task');
  continueButton.onclick = () => {
    const node = tree.nodes.get(selectedKey);
    if (!node || !isArchived(node)) return;
    const draft = buildContinuationDraft(node, tree);
    createContinuation ??= setupCreation({
      api,
      current: () => state,
      selectSession,
      refresh,
      platforms,
      sessionDisplayTitle,
      taskCreationKey,
      showError,
      sourceLabel: (n) => platforms[n.route.platform] || n.route.platform,
      revealSelected: () => {},
    });
    createContinuation(draft.parentNode, draft.agent, { continuation: draft });
  };
  if (work && !selectedKey) selectedKey = work.lastKey();
  function remember(push = false) {
    const url = new URL(location.href);
    if (url.pathname === '/analytics' && view !== 'analytics') url.pathname = '/';
    url.searchParams.set('view', view);
    if (selectedKey) url.searchParams.set('node', selectedKey);
    if (focusKey) url.searchParams.set('focus', focusKey);
    url.searchParams.set('tab', tab);
    url.searchParams.set('tree', mode);
    if (url.pathname + url.search !== location.pathname + location.search)
      history[push ? 'pushState' : 'replaceState'](null, '', url.pathname + url.search);
  }
  function show(next) {
    view = next === 'sessions' ? 'tasks' : next;
    remember(true);
    render();
    if (view === 'tasks') void refresh();
  }
  function activate(id, taskId, options = {}) {
    const n = taskId
      ? [...tree.nodes.values()].find((n) => n.task?.id === taskId)
      : [...tree.nodes.values()].find((n) => n.session?.id === id);
    selectedKey = n?.key || (taskId ? `task:${taskId}` : `session:${id}`);
    pendingKey = n ? '' : selectedKey;
    tab = normalizeTab(options.tab || 'conversation');
    focusKey =
      options.focus && isInBranch(tree, selectedKey, options.focus)
        ? options.focus
        : focusKey && isInBranch(tree, selectedKey, focusKey)
          ? focusKey
          : taskRoot(tree, selectedKey)?.key || selectedKey;
    for (const p of taskPath(tree, selectedKey)) collapsed.delete(p.key);
    view = 'tasks';
    treeSignature = '';
    detailSignature = '';
    remember(true);
    $('session-browser').classList.add('narrow-collapsed');
    $('toggle-browser').setAttribute('aria-expanded', 'false');
    render();
  }
  function choose(n, open = false) {
    if (!n) return;
    selectSession(n.session?.id, n.task?.id, {
      tab: open ? 'conversation' : 'structure',
      focus: focusKey,
    });
  }
  function focus(n) {
    if (!n) return;
    focusKey = n.key;
    choose(n);
  }
  function sync(next) {
    const now = Date.now();
    state = {
      ...next,
      interactions: (next.interactions || []).filter(
        (r) => !Number.isFinite(r.expiresAt) || r.expiresAt > now,
      ),
    };
    tree = buildSessionTree(state);
    pending.sync(tree, state, submitReview);
    const catalog = new Map((state.taskNodes || []).map((n) => [n.key, n]));
    for (const n of tree.nodes.values()) {
      n.record = catalog.get(n.key) || {
        title: n.title,
        objective: n.task?.objective || n.session?.topicObjective || '',
        criteria: n.task?.criteria || n.session?.topicCriteria || '',
        goalState:
          n.task?.state ||
          (!n.session?.topicObjective
            ? 'needs_goal'
            : n.session?.topicCompleted
              ? 'completed'
              : 'active'),
      };
      n.title = n.record.title || n.title;
      n.agent = n.session?.agent || n.agent;
      n.pendingReview = pending.has(n.task?.id);
    }
    inbox = taskInbox(tree, state.interactions);
    const needsInput = new Set(inbox.attention.map((e) => e.node.key));
    for (const n of tree.nodes.values())
      n.displayState = taskDisplayState(n, needsInput.has(n.key));
    if (tree.nodes.has(pendingKey)) pendingKey = '';
    if (!tree.nodes.has(selectedKey) && !pendingKey)
      selectedKey = (work && inbox.recent[0]?.key) || tree.roots[0]?.key || '';
    if (
      work &&
      !tree.nodes.get(selectedKey)?.session &&
      tree.nodes.has(selectedKey) &&
      tab === 'conversation'
    )
      tab = 'structure';
    if (!tree.nodes.has(focusKey) || !isInBranch(tree, selectedKey, focusKey))
      focusKey = taskRoot(tree, selectedKey)?.key || selectedKey;
    return tree.nodes.get(selectedKey)?.session?.id;
  }
  function filtered() {
    return filterSessionTree(tree, {
      query,
      hits: historySearch.hits,
      bot: botFilter,
      displayState: statusFilter,
    });
  }
  function render(next) {
    if (next) state = next;
    if (!state) return;
    for (const b of $('navigation').children) {
      b.classList.toggle('active', b.dataset.view === view);
      b.setAttribute('aria-current', b.dataset.view === view ? 'page' : 'false');
    }
    for (const name of pages) $(`${name}-page`).hidden = view !== name;
    void syncAnalytics();
    const n = tree.nodes.get(selectedKey),
      isTaskView = view === 'tasks';
    const plansAvailable =
      !!state.agentPlans && !!n?.session && !!state.sessionCapabilities?.[n.session.id]?.plans;
    if (tab === 'todos' && !plansAvailable) {
      tab = 'conversation';
      remember();
    }
    $('agent-plans-panel').hidden = !isTaskView || !plansAvailable || tab !== 'todos';
    const wasHidden = $('workspace').hidden;
    $('workspace').hidden = !isTaskView || tab !== 'conversation' || !n?.session;
    if (wasHidden && !$('workspace').hidden) syncTextareaHeight($('prompt'));
    $('empty').hidden = !isTaskView || !!n;
    $('task-context').hidden = !isTaskView || !n;
    $('task-detail').hidden =
      !isTaskView || !n || !['structure', 'results', 'stages'].includes(tab);
    $('records-panel').hidden = !isTaskView || !n?.session || tab !== 'records';
    const target = $(tab === 'records' ? 'records-pending' : 'conversation-interactions');
    if ($('interactions').parentElement !== target) target.append($('interactions'));
    $('token-usage-panel').hidden = !isTaskView || !n?.session || !state.tokenUsage;
    $('session-pending').hidden = !isTaskView || !n || tab !== 'conversation' || !!n.session;
    // Cancelled jobs may retain their workspace without ever opening a session.
    // Their normal session toolbar is hidden in both dashboard layouts.
    if (n && !n.session) {
      continueButton.hidden = !isArchived(n) || !(n.record.workspace || n.task?.workspace);
      if (!continueButton.hidden && continueButton.parentElement !== $('task-tabs').parentElement)
        $('task-tabs').after(continueButton);
    } else if (n && continueButton.parentElement !== $('open-session').parentElement) {
      $('open-session').before(continueButton);
    }
    $('create-child-session').hidden =
      !n?.session || (tab === 'structure' && mode === 'flow' && !n.children.length);
    $('create-child-session').disabled = !!n?.anomaly || n?.task?.state === 'cancelled';
    if (work && n?.anomaly) $('child-new').hidden = true;
    $('create-child-session').textContent = '＋ 新增子任务';
    $('create-child-session').onclick = () => openTaskForm(n);
    for (const b of $('task-tabs').children) {
      b.hidden = b.dataset.tab === 'todos' && !plansAvailable;
      b.classList.toggle('active', b.dataset.tab === tab);
      b.setAttribute('aria-pressed', String(b.dataset.tab === tab));
      b.disabled = b.dataset.tab === 'records' && !state.executionRecords;
      b.title = b.disabled ? '记录服务将在空闲更新后启用' : '';
    }
    $('task-rename').hidden = !isTaskView || !n?.session || !state.taskRename;
    if (isTaskView && n) {
      $('title').textContent = n.title;
      $('subtitle').textContent = n.record.objective || '目标待明确，可在对话中补充。';
    } else {
      $('title').textContent = {
        tasks: '全部任务',
        agents: 'Agents',
        bots: 'Bots',
        overview: 'Overview',
        analytics: 'Analytics',
      }[view];
      $('subtitle').textContent =
        view === 'agents'
          ? '沿用本机登录和配置，工具审批以实际执行请求为准。'
          : view === 'bots'
            ? '管理机器人接入、授权与群行为模式。'
            : view === 'overview'
              ? '查看任务进度，处理审批和提问。'
              : view === 'analytics'
                ? '对比任务用量、缓存效率与运行趋势。'
                : '管理会话、执行状态和交付记录。';
    }
    const options = JSON.stringify(state.channels.map((c) => [c.id, c.displayName]));
    if (bot.dataset.signature !== options) {
      bot.dataset.signature = options;
      bot.replaceChildren(
        new Option('全部 BOT', ''),
        new Option('仅工作台', 'dashboard'),
        ...state.channels.map((c) => new Option(c.displayName || c.id, c.id)),
      );
      bot.value = botFilter;
    }
    $('approval-policy-open').disabled = !state.scopedApprovals;
    renderSidebar();
    renderOverview();
    renderAgents();
    renderBots();
    if (n) renderDetails(n);
    const other = new URL(daily ? '/' : '/work', location.origin);
    if (n) other.searchParams.set('node', n.key);
    $('switch-client').href = other.pathname + other.search;
    if (work)
      work.render({
        tree,
        view,
        tab,
        node: n,
        nodeState,
        inbox,
      });
  }
  function nodeState(n) {
    return taskDisplayLabel(n);
  }
  function nodeButton(n, cls = '', onSelect = () => choose(n)) {
    const b = button('', onSelect, cls);
    b.dataset.nodeKey = n.key;
    b.dataset.status = isArchived(n)
      ? 'closed'
      : {
          active: 'running',
          attention: 'waiting',
          paused: 'interrupted',
        }[n.displayState] || 'idle';
    b.setAttribute('aria-selected', String(n.key === selectedKey));
    b.append(el('strong', '', n.title));
    const meta = el('small', 'session-meta');
    meta.append(el('span', 'session-status', nodeState(n)));
    appendNodeId(meta, n);
    meta.title = taskStatusDetail(n);
    b.append(meta);
    const usage = state.sessionUsage?.[n.session?.id];
    if (usage) {
      if (
        !usage.cumulative?.hasValue &&
        !usage.taskCumulative?.hasValue &&
        !usage.subtree?.total?.hasValue &&
        usage.context === '未上报'
      ) {
        b.append(
          el(
            'small',
            'session-usage is-empty',
            usage.subtree
              ? `含 ${usage.subtree.descendantCount} 子任务 · 用量未上报`
              : '用量未上报',
          ),
        );
      } else {
        const cum = usage.cumulative;
        const taskCum = usage.taskCumulative;
        const sub = usage.subtree;
        const changed = (usage.resets || 0) > 0 || (usage.relays || 0) > 0;
        const changes = [
          usage.resets ? `${usage.resets} 次重置` : '',
          usage.relays ? `${usage.relays} 次接力` : '',
        ]
          .filter(Boolean)
          .join(' · ');
        const summary = el(
          'small',
          'session-usage',
          sub
            ? `总计 ${sub.total.short?.total ?? sub.total.total} · 自身 ${taskCum?.short?.total ?? cum.short?.total ?? cum.total}`
            : changed && taskCum
              ? `任务 ${taskCum.short?.total ?? taskCum.total} · 会话 ${cum.hasValue ? (cum.short?.total ?? cum.total) : '未上报'}`
              : `累计 ${cum.short?.total ?? cum.total} · 入 ${cum.short?.input ?? cum.input} / 出 ${cum.short?.output ?? cum.output}`,
        );
        summary.title = sub
          ? `含 ${sub.descendantCount} 个子任务总计：${sub.total.total} tokens；本任务累计：${taskCum?.total ?? cum.total}${changed ? `（含 ${changes}，当前会话 ${cum.total}）` : ''}；上下文 ${usage.context}`
          : changed && taskCum
            ? `本任务累计（含 ${changes}${usage.compactions ? ` · ${usage.compactions} 次压缩` : ''}）：${taskCum.total} tokens；当前会话：${cum.total}；上下文 ${usage.context}`
            : `${cum.scope}（精确：累计 ${cum.total} · 入 ${cum.input} / 出 ${cum.output}）；上下文 ${usage.context}`;
        b.append(summary);
        if (usage.context !== '未上报') {
          const ctxLine = el(
            'small',
            'session-usage',
            `上下文 ${usage.contextShort ?? usage.context}`,
          );
          ctxLine.title = usage.context;
          b.append(ctxLine);
          appendContextBar(b, usage, el);
        }
      }
    }
    if (n.children.length)
      b.append(el('small', 'node-child-count', `${n.children.length} 个直接子任务`));
    if (n.anomaly) b.append(el('small', 'danger', '关系异常'));
    return b;
  }
  function renderSidebar() {
    const { matches } = filtered(),
      filtering = !!query || !!botFilter || !!statusFilter,
      used = new Set(),
      rootsOnly = listScope === 'roots' && !statusFilter;
    for (const b of scopeSwitch.children) {
      b.setAttribute('aria-pressed', String(b.dataset.scope === (rootsOnly ? 'roots' : 'all')));
      b.disabled = !!statusFilter && b.dataset.scope === 'roots';
      b.title = b.disabled ? '按状态筛选时显示所有匹配的任务' : '';
    }
    const signature = JSON.stringify([
      state.taskNodes,
      state.tasks,
      state.sessions,
      state.workspaceConflicts,
      state.sessionUsage,
      state.interactions,
      selectedKey,
      query,
      botFilter,
      statusFilter,
      listScope,
      inbox.attention.map((e) => [e.node.key, e.label]),
    ]);
    if (signature === treeSignature) return;
    treeSignature = signature;
    const scroll = $('sessions').scrollTop,
      list = [];
    if (work) {
      work.sidebar({
        workspaceConflicts: state.workspaceConflicts,
        sessionUsage: state.sessionUsage,
        tree,
        inbox,
        matches,
        filterKey: JSON.stringify([query, botFilter, statusFilter]),
        selectedKey,
        filtering,
        query,
        historySearch,
        nodeState,
      });
      return;
    }
    const project = (entries) => {
      const groups = new Map();
      for (const e of entries) {
        if (!matches.has(e.node.key)) continue;
        const n = rootsOnly ? taskRoot(tree, e.node.key) : e.node;
        if (!n) continue;
        const old = groups.get(n.key);
        if (old) {
          if (e.requests) (old.requests ??= []).push(...e.requests);
          continue;
        }
        groups.set(n.key, {
          ...e,
          node: n,
          target: e.node,
          requests: e.requests ? [...e.requests] : undefined,
        });
      }
      return [...groups.values()].map((e) => {
        if (rootsOnly && e.requests) {
          e.label = requestLabel(e.requests);
          if (
            e.target.key !== e.node.key ||
            e.requests.some((r) => r.sessionId !== e.node.session?.id)
          )
            e.label = '含下级 · ' + e.label;
        } else if (rootsOnly && e.label && e.target.key !== e.node.key)
          e.label = '下级 · ' + e.label;
        return e;
      });
    };
    const add = (label, entries) => {
      entries = project(entries).filter((e) => !used.has(e.node.key));
      if (!entries.length) return;
      list.push(el('p', 'task-list-label', label));
      for (const { node: n, target, label: reason, tab: targetTab } of entries) {
        used.add(n.key);
        const pick = nodeButton(
          n,
          `session${n.key === selectedKey || (rootsOnly && taskRoot(tree, selectedKey)?.key === n.key) ? ' active' : ''}`,
          () => {
            focusKey = taskRoot(tree, n.key)?.key || n.key;
            if (targetTab)
              selectSession(target.session?.id, target.task?.id, {
                tab: targetTab,
                focus: focusKey,
              });
            else choose(n);
          },
        );
        if (reason) {
          pick.dataset.attention = targetTab === 'records' ? 'pending' : 'preparation';
          pick.append(el('small', 'inbox-reason', reason));
          if (target.key !== n.key)
            pick.append(el('small', 'task-list-path', `前往：${target.title}`));
        }
        const path = taskPath(tree, n.key)
          .slice(0, -1)
          .map((p) => p.title)
          .join(' / ');
        if (path) pick.append(el('small', 'task-list-path', path));
        appendMatch(pick, historySearch.hits.get(target.key), el);
        list.push(pick);
      }
    };
    if (historySearch.pending || historySearch.error)
      list.push(el('p', 'task-list-label', historySearch.error || '正在搜索历史对话…'));
    if (!query) {
      add('待你处理', inbox.attention);
      add('待补充 / 初始化', inbox.preparation);
    }
    if (filtering)
      add(
        '搜索与筛选结果',
        [...tree.nodes.values()]
          .sort(
            (a, b) =>
              (query && compareMatches(a, b, query.toLowerCase(), historySearch.hits)) ||
              byProgress(a, b),
          )
          .map((node) => ({ node })),
      );
    else {
      add(
        '最近使用',
        project(inbox.recent.map((node) => ({ node })))
          .filter((e) => !used.has(e.node.key))
          .slice(0, 6),
      );
      add(
        rootsOnly ? '其他顶层任务' : '其他任务',
        [...tree.nodes.values()].map((node) => ({ node })),
      );
    }
    if (!list.length)
      list.push(
        el(
          'p',
          'empty-inline',
          tree.nodes.size ? '没有匹配的任务。' : '还没有任务，点击上方新建。',
        ),
      );
    $('sessions').replaceChildren(...list);
    $('sessions').scrollTop = scroll;
    const total = rootsOnly ? tree.roots.length : tree.nodes.size,
      matched = rootsOnly
        ? new Set([...matches].map((k) => taskRoot(tree, k)?.key)).size
        : matches.size;
    $('count').textContent = filtering
      ? `${matched} / ${total}`
      : rootsOnly
        ? `${total} 顶层 / ${tree.nodes.size} 项`
        : String(total);
  }
  $('sessions').onkeydown = (e) => {
    if (!['ArrowUp', 'ArrowDown', 'Home', 'End'].includes(e.key)) return;
    const picks = [...$('sessions').querySelectorAll('[data-node-key]')],
      i = picks.indexOf(e.target.closest('[data-node-key]')),
      next =
        e.key === 'Home'
          ? picks[0]
          : e.key === 'End'
            ? picks.at(-1)
            : picks[i + (e.key === 'ArrowDown' ? 1 : -1)];
    if (next) {
      e.preventDefault();
      next.focus();
    }
  };
  async function submitReview(task) {
    if (submitting.has(task.id)) return;
    submitting.add(task.id);
    try {
      await api(`/tasks/${task.id}/accept`, { revision: task.revision });
      await refresh();
    } catch (error) {
      showError(error);
    } finally {
      submitting.delete(task.id);
      const current = tree.nodes.get(selectedKey);
      if (current?.task?.id === task.id) renderRootReview(current);
    }
  }
  function currentReview(n) {
    const current = tree.nodes.get(n.key);
    if (
      selectedKey !== n.key ||
      !awaitingUserReview(current?.task) ||
      deliveryKey(n.task) !== deliveryKey(current.task) ||
      reviewBlocker(current, state.interactions)
    )
      throw Error('交付或任务状态已变化，请重新核对后再操作。');
    return current;
  }
  function openRework(n) {
    const task = n.task,
      dialog = $('rework-dialog'),
      text = $('rework-text'),
      send = $('rework-send'),
      cancel = $('rework-cancel'),
      error = $('rework-error');
    const key = taskCreationKey();
    $('rework-target').textContent = `「${task.title}」第 ${task.revision} 版`;
    text.value = '';
    error.hidden = true;
    send.disabled = true;
    text.oninput = () => {
      send.disabled = !text.value.trim();
      error.hidden = true;
    };
    cancel.onclick = () => dialog.close();
    dialog.oncancel = (e) => {
      if (text.readOnly) e.preventDefault();
    };
    $('rework-form').onsubmit = async (e) => {
      e.preventDefault();
      if (send.disabled) return;
      try {
        currentReview(n);
        if (/^追问[：:]/u.test(text.value.trim()))
          throw Error('返工请直接填写修改要求。要追问，请回到对话。');
        text.readOnly = send.disabled = cancel.disabled = true;
        await api(`/sessions/${task.sessionId}/messages`, {
          key,
          text: text.value.trim(),
          ...(state.rootTaskAcceptance ? { reviewRevision: task.revision } : {}),
        });
        dialog.close();
        if (selectedKey === n.key) choose(n, true);
        await refresh();
      } catch (cause) {
        error.textContent = cause.message;
        error.hidden = false;
      } finally {
        text.readOnly = send.disabled = cancel.disabled = false;
      }
    };
    dialog.showModal();
  }
  function renderRootReview(n) {
    const task = n.task;
    const review = $('root-review');
    review.hidden = !awaitingUserReview(task);
    if (review.hidden) return;
    const action = $('root-review-action'),
      rework = $('root-review-rework'),
      note = $('root-review-note'),
      results = tab === 'results';
    const blocked = reviewBlocker(n, state.interactions);
    const waiting = pending.has(task.id);
    const sending = submitting.has(task.id);
    const version = `第 ${task.revision} 版`;
    rework.hidden = !results || !!blocked || waiting || sending;
    rework.textContent = n.session?.status === 'closed' ? '取消归档后返工' : '要求返工';
    rework.onclick = () => (n.session.status === 'closed' ? choose(n, true) : openRework(n));
    action.hidden = false;
    action.disabled = sending;
    if (sending) {
      note.textContent = `正在提交${version}验收…`;
      action.hidden = true;
    } else if (waiting) {
      note.textContent = `${version}已确认，尚未提交验收。请保持本页打开，服务更新后自动提交。刷新或关闭本页会撤回。`;
      action.textContent = '撤回确认';
      action.onclick = () => {
        pending.cancel(task.id);
        n.pendingReview = false;
        inbox = taskInbox(tree, state.interactions);
        render();
      };
    } else if (blocked) {
      note.textContent = blocked;
      const needsInput =
        n.session?.status === 'waiting' ||
        state.interactions.some((i) => i.sessionId === task.sessionId);
      action.hidden = !needsInput || tab === 'conversation';
      action.textContent = '去处理';
      action.onclick = () => choose(n, true);
    } else if (!results) {
      note.textContent = `主任务${version}待你验收。核对交付后可确认验收或要求返工。`;
      action.textContent = '查看并验收';
      action.onclick = () => $('task-tabs').querySelector('[data-tab="results"]').click();
    } else {
      const supported = !!state.rootTaskAcceptance;
      note.textContent = supported
        ? `请核对${version}交付。通过后归入历史，需要修改可要求返工。`
        : `${version}待验收。当前后端尚未更新，确认可暂存在本页。服务更新后才能提交验收。`;
      action.textContent = supported ? '验收通过' : '更新后提交验收';
      action.onclick = run(async () => {
        const prompt = `确认验收「${task.title}」${version}并归入历史？`;
        const detail = supported
          ? prompt
          : prompt + '\n当前只在本页暂存。服务更新后自动提交本版本，刷新或关闭本页会撤回。';
        if (!(await confirmAction(action.textContent, detail))) return;
        const current = currentReview(n);
        if (supported !== !!state.rootTaskAcceptance) throw Error('验收服务已更新，请重新确认。');
        if (supported) {
          void submitReview(current.task);
          renderRootReview(current);
        } else {
          pending.confirm(current.task);
          current.pendingReview = true;
          inbox = taskInbox(tree, state.interactions);
          render();
        }
      });
    }
  }
  function renderBranchRequests(n) {
    const bar = $('branch-requests'),
      branch = inbox.branches.get(n.key);
    const records = $('task-tabs').querySelector('[data-tab="records"]');
    records.textContent = recordsLabel + (branch ? ' · ' + branch.requests.length : '');
    const sources = branch?.sources ?? [];
    // A single local request is already visible in the conversation. For
    // descendants keep every source reachable even if a long card fills it.
    bar.hidden = !sources.some((s) => s.node.key !== n.key);
    const signature = JSON.stringify([
      n.key,
      sources.map((s) => [s.node.title, s.label, s.requests.map((r) => r.id)]),
    ]);
    if (bar.dataset.signature === signature) return;
    bar.dataset.signature = signature;
    bar.replaceChildren();
    if (bar.hidden) return;
    const summary = el('strong', '', sources.length === 1 ? '下级待处理' : branch.label);
    summary.setAttribute('role', 'status');
    bar.append(summary);
    for (const source of sources) {
      const target = source.node;
      const path = taskPath(tree, target.key)
        .map((p) => p.title)
        .join(' / ');
      const jump = button('', () => {
        selectSession(target.session.id, target.task?.id, {
          tab: state.executionRecords ? 'records' : 'conversation',
        });
        const card = [...$('interactions').children].find(
          (item) => item.dataset.requestId === source.requests[0].id,
        );
        card?.scrollIntoView({ block: 'start' });
      });
      jump.append(
        el('span', '', target.key === n.key ? '本任务' : target.title),
        el('small', '', source.label + ' ›'),
      );
      jump.title = path + ' · ' + source.label;
      jump.setAttribute('aria-label', '查看 ' + jump.title);
      bar.append(jump);
    }
  }
  function renderAcceptanceRetries(n) {
    const panel = $('acceptance-retries');
    const groups = state.retryAcceptance ? acceptanceRetries(tree, n) : [];
    panel.hidden = !groups.length;
    const signature = JSON.stringify([
      n.key,
      groups.map(({ parent, children, items }) => [
        parent.task.id,
        parent.title,
        items,
        children.map((c) => [c.title, c.task.acceptance.reason]),
      ]),
    ]);
    if (panel.dataset.signature === signature) return;
    panel.dataset.signature = signature;
    panel.replaceChildren();
    for (const { parent, children, items } of groups) {
      const row = el('div', 'root-review');
      const single = children.length === 1;
      const note = el(
        'span',
        '',
        single
          ? (children[0] === n ? '' : children[0].title + ' · ') +
              (children[0].task.acceptance.reason || '验收受阻。')
          : parent.title + ' · ' + children.length + ' 项交付验收受阻。',
      );
      note.append(' 父 Agent 需重新验证后才能继续。');
      row.append(note);
      if (single && (children[0] !== n || tab !== 'results'))
        row.append(
          button('查看交付物', () =>
            selectSession(children[0].session.id, children[0].task.id, { tab: 'results' }),
          ),
        );
      if (!single) row.append(button('逐项查看', () => choose(parent)));
      const retry = button(
        single ? '重新验收' : '重新验收 ' + children.length + ' 项',
        run(async () => {
          const list = children.map((c) => c.title + ' · 第 ' + c.task.revision + ' 版').join('\n');
          const detail = `请「${parent.title}」对以下交付重新独立验收？可能重新运行测试，仍需通过验证。\n${list}`;
          if (!(await confirmAction(retry.textContent, detail))) return;
          // Polling replaces the row if the displayed deliveries or retry jobs change.
          if (!retry.isConnected || selectedKey !== n.key)
            throw Error('验收任务已变化，请重新核对交付后再试。');
          retry.disabled = true;
          try {
            await api('/tasks/' + parent.task.id + '/retry-acceptance', { items });
            await refresh();
          } finally {
            retry.disabled = false;
          }
        }),
        'primary',
      );
      row.append(retry);
      panel.append(row);
    }
  }
  function renderDetails(n) {
    renderBranchRequests(n);
    renderRootReview(n);
    renderAcceptanceRetries(n);
    const path = taskPath(tree, n.key);
    $('task-breadcrumbs').replaceChildren();
    for (const [i, p] of path.entries()) {
      if (i) $('task-breadcrumbs').append(el('span', '', '/'));
      $('task-breadcrumbs').append(button(p.title, () => focus(p)));
    }
    $('task-states').replaceChildren(
      el('span', 'task-badge', nodeState(n)),
      el(
        'span',
        'muted',
        [n.agent, platforms[n.route.platform], taskStatusDetail(n)].filter(Boolean).join(' · '),
      ),
    );
    if (n.task?.heldJobs)
      $('task-states').append(el('span', 'task-badge', `${n.task.heldJobs} 项暂存工作`));
    const sessionId = n.session?.id;
    const reports = Array.isArray(state.sessionReportStates)
      ? state.sessionReportStates.find((r) => r.sessionId === sessionId)
      : state.sessionReportStates?.[sessionId];
    const handoffKey = JSON.stringify([selectedKey, sessionId, reports]);
    if (handoffCache?.key !== handoffKey) handoffCache = { key: handoffKey };
    const signature = JSON.stringify([
      n.record,
      n.task,
      n.session,
      n.anomaly,
      n.children.map((child) => [
        child.key,
        child.title,
        child.displayState,
        child.record,
        child.task,
        child.session,
        inbox.branches.get(child.key)?.label,
      ]),
      tree.nodes.get(n.parentKey)?.title,
      state.channels.find((c) => c.id === n.route.account)?.displayName,
      state.agentCatalog,
      handoffKey,
      state.agentStageStates?.[sessionId],
      selectedKey,
      focusKey,
      tab,
      mode,
      query,
      botFilter,
      statusFilter,
      [...collapsed],
    ]);
    if (signature === detailSignature) return;
    detailSignature = signature;
    const panel = $('task-detail');
    panel.replaceChildren();
    if (tab === 'structure') renderStructure(panel, n);
    else if (tab === 'stages') {
      if (!n.session) panel.append(el('p', 'muted', '任务尚未建立会话。'));
      else {
        panel.append(
          button('交接给其他 Agent / 查看报告', () =>
            showAgentRelay(
              api,
              n.session.id,
              state.agentCatalog,
              (stage) => {
                if (stage?.state === 'active' && selectedKey === n.key) {
                  selectSession(n.session.id, n.task?.id, { tab: 'conversation' });
                  $('prompt').focus();
                } else void refresh();
              },
              n.session.agent,
            ),
          ),
        );
        const stageLabels = {
          active: '已启用',
          ended: '已结束',
          preparing: '准备中',
          failed: '失败',
          cancelled: '已取消',
          report_pending: '正在生成任务报告',
          awaiting_confirmation: '等待确认',
          activating: '正在交接',
          awaiting_input: '已交接，等待首次输入',
          submitting: '正在提交交接资料',
          submitted: '交接输入已受理',
          unconfirmed: '提交结果待核对',
        };
        const agentName = (id) => state.agentCatalog?.find((a) => a.id === id)?.name || id;
        for (const stage of state.agentStageStates?.[n.session.id] || [])
          panel.append(
            el(
              'p',
              '',
              `阶段 ${stage.ordinal} · ${agentName(stage.agent)} · ${stageLabels[stage.state] || stage.state}${stage.phase ? ' · ' + (stageLabels[stage.phase] || stage.phase) : ''}`,
            ),
          );
      }
    } else if (tab === 'results') renderResults(panel, n);
  }
  function directChildren(n, children) {
    const list = el('div', 'direct-children');
    list.setAttribute('aria-label', '直接子任务');
    for (const child of children) {
      const branch = inbox.branches.get(child.key);
      const jump = button(
        '',
        () => (daily && child.session ? choose(child, true) : focus(child)),
        'direct-child',
      );
      jump.append(el('strong', '', child.title));
      appendNodeId(jump, child);
      jump.append(
        el(
          'span',
          branch || child.displayState === 'attention' ? 'flow-pending' : '',
          branch?.label || nodeState(child),
        ),
        el('span', '', '›'),
      );
      list.append(jump);
    }
    if (!children.length) {
      const add = button('＋ 新增子任务', () => openTaskForm(n));
      add.disabled = !n.session || !!n.anomaly || n.task?.state === 'cancelled';
      list.append(n.children.length ? el('span', 'muted', '没有符合筛选条件的子任务') : add);
    }
    return list;
  }
  function renderStructure(panel, n) {
    const scope = mode === 'flow' ? n : tree.nodes.get(focusKey) || taskRoot(tree, n.key) || n,
      { visible } = filtered(),
      filtering = !!query || !!botFilter || !!statusFilter;
    const toolbar = el('div', 'structure-toolbar'),
      modes = el('div', 'structure-modes'),
      actions = el('div', 'task-actions');
    for (const [key, label] of [
      ['flow', '直接子任务'],
      ['columns', '分层导航'],
      ['outline', '可折叠大纲'],
    ]) {
      const b = button(label, () => {
        mode = key;
        remember(true);
        detailSignature = '';
        render();
      });
      b.setAttribute('aria-pressed', String(mode === key));
      modes.append(b);
    }
    const back = button('返回上级', () => focus(tree.nodes.get(scope.parentKey)));
    back.disabled = !scope.parentKey;
    actions.append(
      back,
      button('查看整棵树', () => {
        if (mode === 'flow') mode = 'outline';
        focus(taskRoot(tree, n.key));
      }),
    );
    toolbar.append(modes, actions);
    panel.append(toolbar);
    if (mode === 'flow') {
      const branches = n.children.filter((child) => !filtering || visible.has(child.key));
      const total = filtering ? `${branches.length} / ${n.children.length}` : n.children.length;
      const workspace = n.session?.workspace || n.task?.workspace;
      panel.append(
        el(
          'p',
          'structure-scope',
          [workspace, `${total} 个直接子任务`].filter(Boolean).join(' · '),
        ),
        directChildren(n, branches),
      );
      return;
    }
    panel.append(
      el(
        'p',
        'structure-scope',
        `当前分支：${scope.title} · ${scope.children.length} 个直接子任务`,
      ),
    );
    if (mode === 'columns') {
      const columns = el('div', 'structure-columns'),
        path = taskPath(tree, n.key);
      for (const { parent, children } of taskColumns(
        tree,
        scope.key,
        n.key,
        filtering ? visible : undefined,
      )) {
        const column = el('section', 'structure-column'),
          head = button(
            `${parent.title} · ${children.length}`,
            () => focus(parent),
            'structure-column-title',
          );
        column.append(head);
        for (const child of children) {
          const card = nodeButton(child, 'structure-node');
          card.classList.toggle(
            'path-selected',
            path.some((p) => p.key === child.key),
          );
          column.append(card);
        }
        if (!children.length)
          column.append(
            el(
              'p',
              'empty-inline',
              filtering ? '该分支无匹配任务。' : '尚未拆分，可直接执行或新增子任务。',
            ),
          );
        columns.append(column);
      }
      columns.dataset.columns = String(columns.children.length);
      columns.style.setProperty('--columns', String(Math.max(1, columns.children.length)));
      panel.append(columns);
    } else {
      const outline = el('div', 'structure-outline');
      outline.setAttribute('role', 'tree');
      outline.setAttribute('aria-label', '任务结构');
      for (const { node: child, depth } of outlineRows(
        tree,
        scope.key,
        filtering ? new Set() : collapsed,
        filtering ? visible : undefined,
      )) {
        const row = el('div', 'structure-outline-row');
        row.style.setProperty('--depth', String(depth));
        row.setAttribute('role', 'treeitem');
        row.setAttribute('aria-level', String(depth + 1));
        row.setAttribute('aria-selected', String(child.key === n.key));
        if (child.children.length)
          row.setAttribute('aria-expanded', String(filtering || !collapsed.has(child.key)));
        const toggle = button(
          child.children.length ? (collapsed.has(child.key) ? '›' : '⌄') : '·',
          () => {
            if (collapsed.has(child.key)) collapsed.delete(child.key);
            else collapsed.add(child.key);
            detailSignature = '';
            render();
          },
          'node-toggle',
        );
        toggle.disabled = !child.children.length;
        toggle.setAttribute(
          'aria-label',
          `${collapsed.has(child.key) ? '展开' : '折叠'} ${child.title}`,
        );
        row.append(toggle, nodeButton(child, 'structure-outline-pick'));
        outline.append(row);
      }
      panel.append(outline);
    }
    const detail = el('section', 'structure-selected'),
      copy = el('div'),
      controls = el('div', 'task-actions');
    copy.append(
      el('h2', '', n.title),
      el(
        'p',
        'muted',
        taskPath(tree, n.key)
          .map((p) => p.title)
          .join(' / '),
      ),
      el('p', 'task-objective', n.record.objective || '目标待明确，可在对话中补充。'),
    );
    const add = button('新增子任务', () => openTaskForm(n));
    add.disabled = !n.session || !!n.anomaly || n.task?.state === 'cancelled';
    const open = button('打开对话', () => choose(n, true), 'primary');
    open.disabled = !n.session;
    controls.append(
      button('聚焦此任务', () => focus(n)),
      add,
      open,
    );
    detail.append(copy, controls);
    panel.append(detail);
  }
  function renderResults(panel, n) {
    panel.append(
      el('h2', '', '目标与成果'),
      el('p', 'task-objective', n.record.objective || '目标待明确'),
      el('p', 'muted', `验收条件：${n.record.criteria || '尚未指定'}`),
    );
    const report = n.task?.result || n.session?.topicReport?.result;
    if (report) {
      panel.append(
        el(
          'h3',
          '',
          n.task
            ? '已提交成果'
            : n.session.topicReport.reason === 'completed'
              ? '整体完成报告'
              : n.session.topicReport.reason === 'requested'
                ? '按需汇报'
                : '历史报告 · 未确认整体完成',
        ),
        el('p', 'task-objective', report.summary),
      );
      for (const [key, label] of [
        ['artifacts', '产物'],
        ['checks', '验证'],
        ['issues', '遗留问题'],
        ['remainingWork', '待完成'],
      ])
        if (report[key]?.length) {
          panel.append(el('h4', '', label));
          const list = el('ul');
          for (const text of report[key]) list.append(el('li', '', text));
          panel.append(list);
        }
    } else panel.append(el('p', 'empty-inline', '尚未提交成果。归档会保留当前进度。'));
    if (!isArchived(n) && n.task && n.task.executionMode !== 'interactive') {
      const task = n.task,
        actions = el('div', 'task-actions');
      if (task.heldJobs)
        panel.append(
          el(
            'p',
            'muted',
            `${task.heldJobs} 项工作已暂存。新消息可继续，不会自动重放这些工作；核对后可点击“继续暂存工作”。`,
          ),
        );
      if (!['cancelled', 'completed'].includes(task.state)) {
        if (task.heldJobs && !['paused', 'blocked'].includes(task.state))
          actions.append(
            button(
              '继续暂存工作',
              run(async () => {
                await api(`/tasks/${task.id}/resume`, {});
                await refresh();
              }),
            ),
          );
        // Use the conversation's recovery controls so diagnostics and evidence
        // requirements are the same whichever tab the user started from.
        if (task.state === 'blocked' || task.state === 'paused' || n.session?.stopped) {
          if (n.session && n.displayState !== 'active')
            actions.append(button('查看恢复操作', () => choose(n, true)));
        } else if (n.displayState !== 'paused') {
          actions.append(
            button(
              '暂停子树',
              run(async () => {
                await api(`/tasks/${task.id}/pause`, {});
                await refresh();
              }),
            ),
          );
        }
        actions.append(
          button(
            '取消子树',
            () => {
              const dialog = $('confirm-dialog');
              $('confirm-text').textContent =
                `取消「${task.title}」及所有下级任务？运行会停止，历史保留；取消后不能恢复。`;
              $('confirm-yes').onclick = run(async () => {
                await api(`/tasks/${task.id}/cancel`, {});
                dialog.close();
                await refresh();
              });
              dialog.showModal();
            },
            'danger',
          ),
        );
      }
      if (task.link && /^https:\/\/applink\.(feishu\.cn|larksuite\.com)\//.test(task.link)) {
        const a = el('a', 'button-link', '进入飞书话题 ↗');
        a.href = task.link;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        actions.append(a);
      }
      panel.append(actions);
      if (task.error) panel.append(el('p', 'error', task.error));
    }
    if (n.session) renderHandoffs(panel, n);
    const details = el('details', 'task-settings'),
      meta = el('dl', 'task-metadata');
    details.append(el('summary', '', '执行与关联信息'));
    meta.append(
      field('任务 ID', n.record.id || n.key),
      field('直接父级', tree.nodes.get(n.parentKey)?.title),
      field('Agent', n.agent),
      field(
        'BOT / 平台',
        `${state.channels.find((c) => c.id === n.route.account)?.displayName || n.route.account} · ${platforms[n.route.platform]}`,
      ),
      field('工作目录', n.session?.workspace || n.task?.workspace),
      field('对话 ID', n.session?.id),
      field('原生 ID', n.session?.nativeId),
    );
    details.append(meta);
    panel.append(details);
  }
  function renderHandoffs(panel, n) {
    const section = el('section', 'task-result'),
      list = el('div'),
      note = el('p', 'muted', '正在读取版本化报告…');
    section.append(el('h2', '', '交付报告与可复用经验'), note, list);
    panel.append(section);
    const labels = {
        completed: '目标已完成',
        submitted: '已提交，待验收',
        incomplete: '尚未确认完成',
        cancelled: '已取消',
        unknown: '状态待核对',
      },
      status = { pending: '等待整理', running: '正在总结', ready: '可供接续', failed: '整理失败' };
    const received = el('section', 'task-result');
    received.append(
      el('h3', '', '收到的子任务交接资料'),
      el('p', 'footnote', '这些是已登记的资料；Agent 是否已获得它们，请查看对话中该轮的实际输入。'),
    );
    section.append(received);
    const cache = handoffCache;
    void (cache.received ??= api(`/sessions/${n.session.id}/reports/received`))
      .then((data) => {
        if (!section.isConnected) return;
        if (!data.handoffs.length) received.append(el('p', 'muted', '暂无关联交接资料。'));
        for (const h of data.handoffs) {
          const item = el('details', 'task-settings');
          item.append(
            el(
              'summary',
              '',
              `${h.sourceTitle} · v${h.version} · ${labels[h.outcome] || h.outcome}`,
            ),
            el('p', '', h.summary),
          );
          item.append(
            button(
              '查看交接文档 ↗',
              run(async () =>
                showReportDocument(
                  await api(`/sessions/${n.session.id}/reports/${h.reportId}/document`),
                ),
              ),
            ),
          );
          received.append(item);
        }
      })
      .catch(() => {
        delete cache.received;
        received.append(el('p', 'form-error', '交接资料读取失败。'));
      });
    const generate = button(
      '生成 / 重新总结',
      run(async () => {
        generate.disabled = true;
        try {
          await api(`/sessions/${n.session.id}/reports`, { key: taskCreationKey() });
          await refresh();
        } finally {
          generate.disabled = false;
        }
      }),
    );
    section.append(generate);
    let before;
    const load = async (more = false) => {
      try {
        const url = `/sessions/${n.session.id}/reports`;
        const data = await (more ? api(`${url}?before=${before}`) : (cache.reports ??= api(url)));
        if (!section.isConnected) return;
        if (!more) list.replaceChildren();
        note.textContent = data.reports.length
          ? '报告记录了交付依据。归档不会代替验收。'
          : '尚无报告。归档任务或提交任务成果后会自动整理，也可主动生成。';
        for (const r of data.reports) {
          const item = el('details', 'task-settings');
          item.dataset.reportId = r.id;
          item.open = list.childElementCount === 0;
          item.append(
            el(
              'summary',
              '',
              `v${r.version} · ${status[r.state] || r.state} · ${awaitingUserReview(n.task) && r.outcome === 'completed' ? '已提交' : labels[r.outcome] || r.outcome}`,
            ),
            el(
              'p',
              'muted',
              `报告 ID：${r.id} · ${r.quality === 'generated' ? '执行记录总结' : '已记录事实'} · 来源：${r.trigger}`,
            ),
          );
          if (r.warning) item.append(el('p', 'error', r.warning));
          if (r.state === 'ready' && r.trigger === 'close' && !r.notifications) {
            const notify = button(
              '发送报告通知',
              run(async () => {
                notify.disabled = true;
                try {
                  await api(`/sessions/${n.session.id}/reports/${r.id}/notifications`, {});
                  await refresh();
                } finally {
                  notify.disabled = false;
                }
              }),
            );
            item.append(notify);
          }
          for (const n of r.notifications ?? []) {
            const states = {
              pending: '待发送',
              sending: '发送中',
              delivered: '已送达',
              unconfirmed: '结果未确认，未自动重发',
              skipped: '未发送',
            };
            item.append(
              el(
                'p',
                n.state === 'unconfirmed' ? 'error' : 'muted',
                `${n.role === 'source' ? '原会话' : '直接父会话'}通知：${states[n.state] || n.state}${n.detail ? `（${n.detail}）` : ''}`,
              ),
            );
          }
          const b = r.body;
          if (b) {
            item.append(el('p', 'task-objective', b.summary));
            for (const [key, label] of [
              ['deliverables', '交付产物'],
              ['specifications', '接续规格 / 接口 / 研究口径'],
              ['validation', '验证记录'],
              ['risks', '风险与限制'],
              ['remainingWork', '遗留事项'],
              ['nextSteps', '下一步'],
              ['lessons', '可复用经验'],
            ]) {
              if (!b[key]?.length) continue;
              item.append(el('h3', '', label));
              for (const value of b[key]) {
                const text =
                  typeof value === 'string'
                    ? value
                    : Object.entries(value)
                        .map(
                          ([k, v]) =>
                            `${{ name: '名称', kind: '类型', location: '位置', description: '说明', content: '规格', result: '结果', evidence: '依据', summary: '经验', appliesWhen: '适用条件', practice: '做法', cautions: '限制' }[k] || k}：${Array.isArray(v) ? v.join('、') : v}`,
                        )
                        .join('\n');
                item.append(el('p', 'task-objective', text));
              }
            }
          }
          list.append(item);
        }
        before = data.reports.at(-1)?.version;
        moreButton.hidden = data.reports.length < 20;
      } catch (error) {
        if (!more) delete cache.reports;
        if (section.isConnected) note.textContent = error.message;
      }
    };
    const moreButton = button('加载更早报告', () => void load(true));
    moreButton.hidden = true;
    section.append(moreButton);
    void load();
  }
  const board = $('ops-live-board');
  let opsTimer;
  function syncOpsTimer() {
    clearInterval(opsTimer);
    if (document.hidden || board.hidden || $('overview-page').hidden) return;
    const timers = board.querySelectorAll('[data-started-at]');
    if (!timers.length) return;
    const tick = () => {
      for (const timer of timers)
        timer.textContent = formatElapsed(Number(timer.dataset.startedAt));
    };
    tick();
    opsTimer = setInterval(tick, 1000);
  }
  document.addEventListener('visibilitychange', syncOpsTimer);
  function renderLiveOps() {
    const { sessions, active, limit, waitingCount, conflictCount } = collectLiveOpsSessions(state);
    const summary = el('div', 'ops-summary');
    summary.append(
      el('strong', '', `运行中 ${active} / ${limit || '并发上限 无限制'}`),
      el('span', waitingCount ? 'waiting' : '', '待处理 ' + waitingCount),
      el('span', conflictCount ? 'conflict' : '', '目录冲突 ' + conflictCount),
    );
    board.replaceChildren(summary);
    if (!sessions.length) {
      board.append(el('p', 'ops-idle', '当前没有运行中的任务 · Agent 空闲待命'));
    } else {
      const grid = el('div', 'ops-grid');
      const byId = new Map([...tree.nodes.values()].map((n) => [n.session?.id, n]));
      for (const session of sessions) {
        const { id, workspace, activeRun } = session;
        const n = byId.get(id);
        const card = el('article', 'ops-card');
        const waiting = session.status === 'waiting';
        const meta = el('div', 'ops-meta');
        const dir = el('span', '', workspace?.split(/[/\\]/).filter(Boolean).at(-1) || workspace);
        dir.title = workspace;
        meta.append(
          el('code', '', '#' + shortId(n?.task?.id || id)),
          el('span', 'tag', session.agent),
          dir,
        );
        const runInfo = el('div', 'ops-run');
        runInfo.append(el('span', waiting ? 'waiting' : '', waiting ? '待处理' : '运行中'));
        if (activeRun?.tool) runInfo.append(el('span', '', activeRun.tool));
        if (Number.isFinite(activeRun?.startedAt)) {
          const timer = el('span');
          timer.dataset.startedAt = activeRun.startedAt;
          runInfo.append(timer);
        }
        card.append(el('strong', '', n?.title || sessionDisplayTitle(session)), meta, runInfo);
        appendContextBar(card, state.sessionUsage?.[id], el);
        const actions = el('div', 'ops-actions');
        const open = () => selectSession(id, n?.task?.id, { tab: 'conversation' });
        actions.append(button('打开', open));
        if (onPinWatch) actions.append(button('分屏盯盘', () => onPinWatch(id)));
        if (waiting) actions.append(button('去处理', () => openInbox(id), 'primary'));
        else {
          const stop = button(
            '停止',
            run(async () => {
              stop.disabled = true;
              try {
                await api('/sessions/' + id + '/stop', {});
                await refresh();
              } finally {
                stop.disabled = false;
              }
            }),
            'danger',
          );
          actions.append(stop);
        }
        card.append(actions);
        grid.append(card);
      }
      board.append(grid);
    }
    syncOpsTimer();
  }
  function renderOverview() {
    board.hidden = view !== 'overview';
    if (board.hidden) {
      clearInterval(opsTimer);
      return;
    }
    renderLiveOps();
    const metrics = [
      ['已接入 BOT', state.channels.length, '各通道保持独立授权'],
      ['任务', tree.nodes.size, `${tree.roots.length} 个顶层任务`],
      ['执行中', state.sessions.filter((s) => s.status === 'running').length, '保留原生上下文'],
      ['等待确认', state.interactions.length, '问题与工具审批'],
    ];
    const signature = JSON.stringify([
      metrics,
      tree.roots
        .slice(0, 6)
        .map((n) => [n.key, n.title, nodeState(n), n.record.objective, n.children.length, n.agent]),
      inbox.attention.map((e) => [
        e.node.key,
        e.node.session?.id,
        e.tab,
        e.label,
        taskPath(tree, e.node.key).map((n) => n.title),
      ]),
    ]);
    if (signature === overviewSignature) return;
    overviewSignature = signature;
    $('metrics').replaceChildren(
      ...metrics.map(([label, value, note]) => {
        const card = el('div', 'metric');
        card.append(
          el('span', 'eyebrow', label),
          el('strong', '', String(value)),
          el('small', '', note),
        );
        return card;
      }),
    );
    $('recent-tasks').replaceChildren(
      ...(tree.roots.length
        ? tree.roots.slice(0, 6).map((n) => {
            const b = button('', () => focus(n), 'root-card');
            b.append(
              el('span', 'task-badge', nodeState(n)),
              el('h3', '', n.title),
              el('p', '', n.record.objective || '目标待明确'),
              el('small', '', `${n.children.length} 个直接子任务 · ${n.agent}`),
            );
            return b;
          })
        : [el('p', 'empty-inline', '还没有任务，创建后可以直接对话或逐层拆分。')]),
    );
    $('attention').replaceChildren(
      ...(inbox.attention.length
        ? inbox.attention.map((e) => {
            const b = button(
              '',
              () => selectSession(e.node.session.id, e.node.task?.id, { tab: e.tab }),
              'attention-item',
            );
            b.append(
              el('strong', '', e.label),
              el(
                'small',
                '',
                taskPath(tree, e.node.key)
                  .map((n) => n.title)
                  .join(' / '),
              ),
            );
            return b;
          })
        : [el('p', 'empty-inline', '当前没有待处理的问题、审批或验收。')]),
    );
  }
  function renderAgents() {
    const agents =
        state.agentCatalog ||
        ['codex', 'claude', 'opencode', 'traecli', 'agy', 'pi'].map((id) => ({
          id,
          name: {
            codex: 'Codex',
            claude: 'Claude Code',
            opencode: 'OpenCode',
            traecli: 'TRAE CLI',
            agy: 'Antigravity CLI',
            pi: 'Pi',
          }[id],
        })),
      signature = JSON.stringify([agents, state.sessions]);
    if (signature === agentSignature) return;
    agentSignature = signature;
    $('agents').replaceChildren(
      ...agents.map((a) => {
        const card = el('article', 'bot-card'),
          sessions = state.sessions.filter((s) => s.agent === a.id);
        card.append(
          el('h2', '', a.name),
          el(
            'p',
            '',
            `${sessions.length} 个任务对话 · ${sessions.filter((s) => s.status === 'running').length} 个执行中${a.default ? ' · 默认 Agent' : ''}`,
          ),
        );
        const capabilities = [
          a.canCompact ? '原生压缩' : null,
          a.supportsWorkspaceSwitch ? '保留上下文切目录' : null,
          a.canControlLoops ? '原生循环管理' : null,
        ].filter(Boolean);
        if (capabilities.length) card.append(el('small', 'muted', capabilities.join(' · ')));
        const actions = el('div', 'task-actions');
        actions.append(button(`用 ${a.name} 新建任务`, () => openTaskForm(undefined, a.id)));
        card.append(actions);
        return card;
      }),
    );
  }
  function openTaskForm(parent, agent) {
    if (!state) {
      showError(Error('页面尚未连接，请稍后重试。'));
      return;
    }
    if (work) return work.create(parent, agent);
    let key;
    try {
      key = taskCreationKey();
    } catch (error) {
      showError(error);
      return;
    }
    const target = parent?.key;
    $('task-form-title').textContent = parent ? '新增子任务' : '新建任务';
    $('task-title-input').value = '';
    $('task-objective-input').value = '';
    $('task-objective-input').required = false;
    $('task-criteria-input').value = '按目标完成并提供可核验成果';
    $('task-source-label').hidden = !!parent;
    $('task-workspace-label').hidden = false;
    $('task-context-label').hidden = true;
    $('task-context-input').value = '';
    $('task-start-now').checked = false;
    $('task-source').onchange = () => {
      if (!parent) {
        const source = state.sessions.find((s) => s.id === $('task-source').value);
        $('task-workspace-input').value = source?.workspace || state.defaultWorkspace;
      }
    };
    $('task-start-now').onchange = () => {
      $('task-objective-input').required = $('task-start-now').checked;
      $('task-save').textContent = $('task-start-now').checked ? '创建并执行' : '创建任务';
    };
    $('task-form-note').textContent = parent
      ? `直接父任务：${parent.title} · ${parent.record.id || parent.key}。新任务具有独立对话，默认等待输入。工作目录默认继承当前父任务，也可显式修改。`
      : '选择聊天入口后，可在工作台和原聊天中继续同一任务。选群聊时，请确认群成员可以看到任务内容。';
    $('task-source').replaceChildren(
      new Option('不指定来源聊天', ''),
      ...state.sessions
        .filter((s) => s.route.platform !== 'local' && s.status !== 'closed')
        .map(
          (s) =>
            new Option(
              `${sessionDisplayTitle(s)} · ${platforms[s.route.platform]} · ${s.id.slice(0, 8)}`,
              s.id,
            ),
        ),
    );
    $('task-agent').value = agent || parent?.agent || state.defaultAgent;
    $('task-workspace-input').value =
      parent?.session?.workspace || parent?.workspace || state.defaultWorkspace;
    $('task-form-error').textContent = '';
    $('task-save').disabled = false;
    $('task-save').textContent = '创建任务';
    $('task-dialog').showModal();
    $('task-form').onsubmit = (e) => {
      e.preventDefault();
      void (async () => {
        const save = $('task-save');
        save.disabled = true;
        try {
          const workspace = $('task-workspace-input').value.trim(),
            source = $('task-source').value,
            input = {
              key,
              title: $('task-title-input').value,
              objective: $('task-objective-input').value,
              criteria: $('task-criteria-input').value,
              agent: $('task-agent').value,
              start: $('task-start-now').checked,
              ...(workspace ? { workspace } : {}),
              ...(!target && source ? { sourceSessionId: source } : {}),
            };
          const node = await api(target ? `/task-nodes/${target}/children` : '/task-nodes', input);
          $('task-dialog').close();
          await refresh();
          selectSession(node.sessionId, node.taskId, {
            tab: 'structure',
            focus: target || node.key,
          });
        } catch (error) {
          $('task-form-error').textContent = error.message;
        } finally {
          save.disabled = false;
        }
      })();
    };
  }
  window.addEventListener('popstate', () => {
    const url = new URLSearchParams(location.search);
    view = dashboardView(location.pathname, url);
    selectedKey = url.get('node') || '';
    focusKey = url.get('focus') || '';
    tab = normalizeTab(url.get('tab'));
    mode = treeMode(url.get('tree'));
    treeSignature = '';
    detailSignature = '';
    restoreSelection();
  });
  function renderBots() {
    const counts = state.channels.map((c) => [
      c.id,
      state.sessions.filter((s) => s.route.account === c.id).length,
      (state.tasks || []).filter((t) => t.route.account === c.id).length,
    ]);
    const signature = JSON.stringify([state.channels, counts]);
    if (signature === botSignature) return;
    botSignature = signature;
    $('channels').replaceChildren(
      ...(state.channels.length
        ? state.channels.map((c) => {
            const card = el('article', 'bot-card'),
              sessions = state.sessions.filter((s) => s.route.account === c.id),
              tasks = (state.tasks || []).filter((t) => t.route.account === c.id);
            const avatar = el('img', 'bot-icon');
            avatar.src = '/tab-ai.png';
            avatar.alt = '';
            card.append(
              avatar,
              el('span', 'eyebrow', platforms[c.type]),
              el('h2', '', c.displayName || c.id),
              el('code', '', c.id),
              el(
                'p',
                '',
                `${[...tree.nodes.values()].filter((n) => n.route.account === c.id).length} 个任务 · ${c.allowedUserCount ?? '—'} 位授权用户`,
              ),
              el('small', 'muted', c.defaultWorkspace || '使用实例默认工作区'),
            );
            const label = el('label', '', 'BOT 角色'),
              role = el('select');
            role.append(
              new Option('普通 BOT · 自身范围', 'scoped'),
              new Option('Manager · 全局管理', 'manager'),
            );
            role.value = c.manager ? 'manager' : 'scoped';
            role.setAttribute('aria-label', `${c.displayName || c.id} 角色`);
            role.onchange = run(async () => {
              role.disabled = true;
              try {
                await api(`/channels/${encodeURIComponent(c.id)}/role`, {
                  manager: role.value === 'manager',
                });
                await refresh();
              } catch (e) {
                role.value = c.manager ? 'manager' : 'scoped';
                throw e;
              } finally {
                role.disabled = false;
              }
            });
            label.append(role);
            card.append(label);
            const actions = el('div', 'task-actions');
            actions.append(
              button('编辑名称 / 目录', () => openBotForm(c)),
              button('查看任务', () => {
                botFilter = c.id;
                bot.value = c.id;
                treeSignature = '';
                show('tasks');
              }),
            );
            card.append(actions);
            if (c.connection)
              card.append(
                el(
                  'p',
                  c.connection.state === 'error' ? 'form-error' : 'footnote',
                  `${{ starting: '连接中', ready: '连接已启动', error: '连接异常' }[c.connection.state] || c.connection.state} · ${c.connection.detail}`,
                ),
              );
            if (c.type === 'lark') {
              const d = el('details', 'group-mode-controls');
              d.append(el('summary', '', '群行为模式'));
              const configured = el('div');
              for (const [chat, mode] of Object.entries(c.groupModes || {}))
                configured.append(el('p', '', `${chat} · ${mode}`));
              d.append(configured);
              const form = el('form'),
                chat = el('input'),
                mode = el('select'),
                save = el('button', '', '保存群模式');
              chat.placeholder = '群 chat_id（oc_…）';
              chat.setAttribute('aria-label', '群 ID');
              chat.required = true;
              chat.pattern = 'oc_[A-Za-z0-9_-]{1,128}';
              mode.setAttribute('aria-label', '群行为模式');
              mode.append(
                new Option('仅 @ 触发', 'mention'),
                new Option('收集参考，仅 @ 回复', 'context'),
                new Option('自动响应', 'auto'),
              );
              save.type = 'submit';
              form.append(chat, mode, save);
              form.onsubmit = (e) => {
                e.preventDefault();
                void run(async () => {
                  save.disabled = true;
                  try {
                    const result = await api(`/channels/${encodeURIComponent(c.id)}/group-mode`, {
                      chatId: chat.value.trim(),
                      mode: mode.value,
                    });
                    await refresh();
                    showGroupPermission(result);
                  } finally {
                    save.disabled = false;
                  }
                })();
              };
              d.append(
                form,
                el(
                  'p',
                  'footnote',
                  '全量模式需要平台的 im:message.group_msg 权限；仅授权用户可以触发任务。',
                ),
              );
              card.append(d);
            }
            if (c.type === 'wecom')
              card.append(
                el(
                  'p',
                  'footnote',
                  c.contextGroups?.length
                    ? `群聊补读：已启用 ${c.contextGroups.length} 个群。触发时通过官方 CLI 补读近 24 小时最多 20 条参考，普通消息不单独唤醒 Agent。`
                    : '群聊补读：未启用。可在配置中设置 contextGroups，并为同一机器人授权官方 CLI。',
                ),
              );
            return card;
          })
        : [el('p', 'empty-inline', '尚未接入机器人，点击右上角开始接入。')]),
    );
  }
  function showGroupPermission(result) {
    if (!result.permission || result.permission.status === 'ready') return;
    const dialog = el('dialog'),
      heading = el('h2', '', '群消息权限待确认'),
      message = el('p'),
      links = el('div'),
      actions = el('div', 'dialog-actions');
    const update = (r) => {
      result = r;
      const p = r.permission;
      heading.textContent =
        p?.status === 'ready'
          ? '群消息权限已验证'
          : p?.status === 'missing'
            ? '申请群消息权限'
            : '群消息权限待确认';
      message.textContent = `已保存 ${r.mode} 模式。${p?.message || '请重新检查权限。'}`;
      links.replaceChildren();
      if (p?.url && p.status !== 'ready') {
        const a = el('a', '', '打开权限申请入口 ↗');
        a.href = p.url;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        links.append(a);
        if (p.qrDataUrl) {
          const image = el('img');
          image.src = p.qrDataUrl;
          image.alt = '群消息权限申请二维码';
          image.width = 240;
          image.height = 240;
          image.style.display = 'block';
          image.style.maxWidth = '100%';
          links.append(image);
        }
        links.append(
          el(
            'p',
            'footnote',
            '由应用开发者／管理员申请、发布并完成审核后，再检查权限。群模式配置不会代替平台授权。',
          ),
        );
      }
    };
    const check = button('重新检查权限', () => {
      void run(async () => {
        check.disabled = true;
        try {
          update(
            await api('/management', {
              intent: 'group_mode.get',
              parameters: { botId: result.id, chatId: result.chatId },
            }),
          );
        } finally {
          check.disabled = false;
        }
      })();
    });
    actions.append(
      button('关闭', () => dialog.close()),
      check,
    );
    dialog.append(heading, message, links, actions);
    document.body.append(dialog);
    dialog.onclose = () => dialog.remove();
    update(result);
    dialog.showModal();
  }
  function openBotForm(c) {
    $('bot-name').value = c.displayName || c.id;
    $('bot-workspace').value = c.defaultWorkspace || state.defaultWorkspace;
    $('bot-form-error').textContent = '';
    $('bot-dialog').showModal();
    $('bot-form').onsubmit = (e) => {
      e.preventDefault();
      void (async () => {
        const save = $('bot-save');
        save.disabled = true;
        try {
          await api(`/channels/${encodeURIComponent(c.id)}/details`, {
            displayName: $('bot-name').value,
            defaultWorkspace: $('bot-workspace').value,
          });
          $('bot-dialog').close();
          await refresh();
        } catch (error) {
          $('bot-form-error').textContent = error.message;
        } finally {
          save.disabled = false;
        }
      })();
    };
  }
  return {
    render,
    show,
    sync,
    activate,
    redrawUnread: work?.redrawUnread,
    configureChild(sessionId, draft) {
      const parent = tree.nodes.get(selectedKey);
      if (!work || !parent?.session || parent.session.id !== sessionId || parent.anomaly)
        throw Error('当前任务已变化，请重新选择。');
      work.create(parent, undefined, { childDraft: draft });
    },
    deactivateAnalytics: () => analyticsUI?.deactivate(),
    clearPendingReviews: pending.clear,
    pendingInteractions: () => inbox?.branches.get(selectedKey)?.requests ?? [],
  };
}

export function createExecutionRecords({ api, showError }) {
  const $ = (id) => document.getElementById(id);
  const labels = {
    pending: '等待审批',
    allowed: '已允许',
    denied: '已拒绝',
    timed_out: '审批超时',
    cancelled: '已结束，未批准',
    ended_unknown: '已结束，结果未记录',
    answered: '已回答',
    running: '等待工具结果',
    waiting_answer: '待回答',
    completed: '执行成功',
    failed: '执行失败',
    interrupted: '已中断',
    unknown: '结果未上报',
  };
  const element = (tag, className, text) => {
    const e = document.createElement(tag);
    if (className) e.className = className;
    if (text !== undefined) e.textContent = String(text);
    return e;
  };

  let session,
    kind = 'approvals',
    query = '',
    items = [],
    cursor,
    signature = '',
    generation = 0,
    loading = false,
    loadedOlder = false,
    searchTimer;
  const list = $('records-list'),
    search = $('records-search'),
    more = $('records-more'),
    refresh = $('records-refresh');
  const expanded = new Set();
  const note = (text) => {
    $('records-note').textContent = text;
  };
  function render() {
    list.replaceChildren(
      ...items.map((record) => {
        const request = record.request,
          status = record.status,
          identifier = request?.id || `${record.runId}:${record.id}`,
          key = String(record.eventId);
        const item = element('details', 'record-item');
        item.dataset.recordId = identifier;
        item.open = expanded.has(key);
        item.ontoggle = () => {
          if (item.open) expanded.add(key);
          else expanded.delete(key);
        };
        const caller = session;
        const openDetail = (event) => {
          event.preventDefault();
          event.stopPropagation();
          const control = event.currentTarget.dataset.recordDetailControl;
          showToolDetail(record, {
            isCurrent: () => session === caller,
            returnFocus: () =>
              [...list.querySelectorAll('.record-item')]
                .find((row) => row.dataset.recordId === identifier)
                ?.querySelector(control === 'name' ? '.record-tool-name' : '.record-detail-read'),
          });
        };
        const name = element(
          request ? 'strong' : 'button',
          request ? '' : 'record-tool-name',
          request?.approvalSummary?.operation || request?.title || record.name,
        );
        if (!request) {
          name.type = 'button';
          name.dataset.recordDetailControl = 'name';
          name.onclick = openDetail;
          name.setAttribute('aria-label', '查看完整工具详情：' + record.name);
        }
        const summary = element('summary'),
          badge = element('span', 'record-status ' + status, labels[status] || status);
        summary.append(badge, name, element('time', '', new Date(record.at).toLocaleString()));
        item.append(summary);
        const meta = element('dl', 'record-facts');
        for (const [name, value] of request
          ? [
              ['审批 ID', request.id],
              ['请求时间', new Date(request.createdAt).toLocaleString()],
              [
                '截止时间',
                request.expiresAt ? new Date(request.expiresAt).toLocaleString() : '未记录',
              ],
              [
                '处理时间',
                record.settledAt ? new Date(record.settledAt).toLocaleString() : '未记录',
              ],
            ]
          : [
              ['轮次 ID', record.runId],
              ['工具 ID', record.id],
              ['数据库事件 ID', record.eventId],
              ['退出码', record.exitCode ?? '未上报'],
            ]) {
          meta.append(element('dt', '', name), element('dd', '', value));
        }
        item.append(meta);
        if (request) {
          if (record.risk)
            item.append(
              element(
                'p',
                '',
                `风险：${{ low: '低', medium: '中', high: '高', unknown: '未知' }[record.risk.level]} · ${record.risk.reason} · 依据 ${record.risk.rule}`,
              ),
            );
          if (record.decisionSource)
            item.append(
              element(
                'p',
                'footnote',
                `决定来源：${{ human: '用户', rule: '风险规则', grant: record.risk?.version === '3' ? '框架授权' : '按类授权', 'native-grant': '原生精确授权' }[record.decisionSource] || record.decisionSource}`,
              ),
            );
          if (record.risk?.profile)
            item.append(
              element(
                'p',
                'footnote',
                `${record.risk.version === '3' ? '命令类型' : '执行授权'}：${record.risk.profile.id === 'trusted-project-test' ? '项目测试' : '限定本机检查'}${record.risk.profile.project ? ` · ${record.risk.profile.project}` : ''} · 原生本次权限；非操作系统隔离保证`,
              ),
            );
          if (request.approvalSummary?.facts)
            for (const f of request.approvalSummary.facts)
              item.append(element('p', '', `${f.label}：${f.value}`));
          item.append(element('strong', '', '原始审批请求'), element('pre', '', request.detail));
          if (record.decisionSource === 'grant' && record.risk?.scope?.directory)
            item.append(element('p', '', '已复用本轮目录授权 · ' + record.risk.scope.label));
          else if (record.answer?.scope)
            item.append(
              element(
                'p',
                '',
                `授权范围：${record.answer.scope === 'auto' ? '常规操作自动批准（高风险和未知仍确认）' : ['class', 'directory'].includes(record.answer.scope) ? (request.approvalOffer ? '本轮 · ' + request.approvalRisk?.scope?.label : '本阶段这一类受限操作') : record.answer.scope === 'session' ? '仅此会话（当时的原生授权范围）' : '仅本次'}${record.automatic ? ' · 自动批准' : ''}`,
              ),
            );
          if (record.answer)
            item.append(
              element('strong', '', '审批决定'),
              element('pre', '', JSON.stringify(record.answer, null, 2)),
            );
          item.append(
            element(
              'p',
              'footnote',
              '审批允许仅表示授权；实际执行结果请切换“工具执行”。历史记录不能重复授权。',
            ),
          );
        } else {
          const expand = element('button', 'record-detail-read', '展开阅读');
          expand.type = 'button';
          expand.dataset.recordDetailControl = 'body';
          expand.onclick = openDetail;
          item.append(expand);
          if (record.input)
            item.append(element('strong', '', '调用内容'), element('pre', '', record.input));
          if (record.output)
            item.append(element('strong', '', '执行结果'), element('pre', '', record.output));
          if (!record.output) item.append(element('p', 'footnote', '原生 Agent 未上报输出。'));
        }
        return item;
      }),
    );
    if (!items.length)
      list.append(
        element(
          'p',
          'empty-inline',
          query
            ? '没有匹配记录，请尝试审批 ID、轮次 ID、工具 ID 或关键词。'
            : kind === 'approvals'
              ? '本任务暂无工具审批记录。'
              : '本任务暂无工具执行记录。',
        ),
      );
    more.hidden = !cursor;
    more.disabled = loading;
    for (const b of $('records-kinds').children)
      b.setAttribute('aria-pressed', String(b.dataset.kind === kind));
  }
  async function load(append = false) {
    if (!session) return;
    const id = session,
      version = ++generation;
    loading = true;
    refresh.disabled = true;
    more.disabled = true;
    try {
      const params = new URLSearchParams({ kind, q: query, limit: '30' });
      if (append && cursor) params.set('before', String(cursor));
      const data = await api(`/sessions/${id}/records?${params}`);
      if (version !== generation || id !== session) return;
      const policy = data.approvalStatus;
      if ($('records-approval-status'))
        $('records-approval-status').textContent = policy
          ? [
              policy.paused ? '框架自动批准已暂停' : policy.label,
              '原生沙箱 ' + (policy.sandbox || '未上报'),
              '网络 ' +
                (policy.network === undefined ? '未上报' : policy.network ? '允许' : '受限'),
              '框架授权 ' + policy.grantCount + ' 项',
            ].join(' · ')
          : '';
      const incoming = append ? [...items, ...data.items] : data.items,
        unique = [
          ...new Map(
            incoming.map((r) => [r.kind === 'tool' ? `${r.runId}:${r.id}` : r.request.id, r]),
          ).values(),
        ];
      if (append) loadedOlder = true;
      cursor = data.nextBefore;
      const next = JSON.stringify(unique);
      if (next !== signature) {
        items = unique;
        signature = next;
        render();
      } else {
        more.hidden = !cursor;
      }
      const token = data.tokenInformation;
      const recordsUsage = $('records-usage');
      if (token) {
        const parts = [
          `上下文 ${token.contextShort ?? token.context}`,
          `当前会话 ${token.totalShort ?? token.total}`,
        ];
        if (((token.resets ?? 0) > 0 || (token.relays ?? 0) > 0) && token.taskCumulative)
          parts.push(`任务累计 ${token.taskCumulative.short?.total ?? token.taskCumulative.total}`);
        if (token.subtree)
          parts.push(
            `含子任务总计 ${token.subtree.total.short?.total ?? token.subtree.total.total}`,
          );
        parts.push(`${token.currentRound?.label ?? '本轮'} ${token.roundShort ?? token.round}`);
        recordsUsage.textContent = parts.join(' · ');
        recordsUsage.title = `上下文：${token.context} · 消耗：${token.total}。${token.details.map((f) => `${f.label}：${f.value}`).join('；')}`;
      } else {
        recordsUsage.textContent = '原生 Agent 尚未上报本会话的 token 用量。';
        recordsUsage.title = '';
      }
      note(
        `已展示 ${unique.length} 项${cursor ? '，可加载更早记录' : ''}。${loadedOlder ? '点击刷新返回最新列表。' : '自动刷新最新记录。'}按本任务查询；聊天卡片仅为摘要，原生输出可能已截断。`,
      );
    } catch (error) {
      if (version === generation) {
        note('记录加载失败，可点击刷新重试。');
        showError(error);
      }
    } finally {
      if (version === generation) {
        loading = false;
        refresh.disabled = false;
        more.disabled = false;
      }
    }
  }
  function reset() {
    generation++;
    items = [];
    cursor = undefined;
    loadedOlder = false;
    signature = '';
    expanded.clear();
    $('records-usage').textContent = '';
    if ($('records-approval-status')) $('records-approval-status').textContent = '';
    render();
    void load();
  }
  for (const [value, label] of [
    ['approvals', '审批记录'],
    ['tools', '工具执行'],
  ]) {
    const b = element('button', '', label);
    b.type = 'button';
    b.dataset.kind = value;
    b.onclick = () => {
      kind = value;
      reset();
    };
    $('records-kinds').append(b);
  }
  search.oninput = () => {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => {
      query = search.value.trim();
      reset();
    }, 250);
  };
  refresh.onclick = () => {
    reset();
  };
  more.onclick = () => void load(true);
  return {
    refresh(id) {
      if (id !== session) {
        session = id;
        query = '';
        search.value = '';
        reset();
      } else if (!loading && !loadedOlder) void load();
    },
    hide() {
      if (loading) {
        generation++;
        loading = false;
        refresh.disabled = false;
      }
    },
  };
}

const planStatusLabels = {
  pending: '待处理',
  in_progress: '进行中',
  completed: '已完成',
  cancelled: '已取消',
};
const planRunLabels = {
  running: '执行中',
  completed: '本轮已结束',
  failed: '本轮失败',
  interrupted: '本轮已中断',
  unknown: '状态未确认',
};
export const filterPlanSteps = (steps, status) =>
  status === 'all' ? steps : steps.filter((step) => step.status === status);
export function createAgentPlans({ api }) {
  const $ = (id) => document.getElementById(id),
    el = (tag, cls, text) => {
      const node = document.createElement(tag);
      if (cls) node.className = cls;
      if (text !== undefined) node.textContent = text;
      return node;
    };
  let session,
    generation = 0,
    loading = false,
    plans = [],
    currentRun,
    cursor,
    older = false,
    filter = 'all',
    signature = '';
  const expanded = new Map();
  const refresh = $('agent-plans-refresh'),
    more = $('agent-plans-more'),
    note = $('agent-plans-note'),
    list = $('agent-plans-list'),
    filters = $('agent-plans-filters');
  function render() {
    for (const b of filters.children)
      b.setAttribute('aria-pressed', String(b.dataset.status === filter));
    const cards = [];
    if (currentRun && !plans.some((p) => p.runId === currentRun.runId))
      cards.push(
        el(
          'p',
          'empty-inline',
          currentRun.status === 'running'
            ? 'Agent 正在执行，当前轮次尚未生成待办。'
            : '最近一轮未生成待办；下方可查看此前计划。',
        ),
      );
    for (const plan of plans) {
      const steps = filterPlanSteps(plan.steps, filter);
      if (filter !== 'all' && !steps.length) continue;
      const card = el('details', 'agent-plan');
      card.open = filter !== 'all' || (expanded.get(plan.runId) ?? plan.current);
      card.ontoggle = () => expanded.set(plan.runId, card.open);
      const summary = el('summary'),
        heading = el('strong', '', plan.title),
        badge = el(
          'span',
          'record-status ' +
            (plan.runStatus === 'completed'
              ? 'completed'
              : plan.runStatus === 'running'
                ? 'running'
                : 'unknown'),
          planRunLabels[plan.runStatus] || plan.runStatus,
        );
      summary.append(
        heading,
        badge,
        el('span', 'muted', `${plan.counts.completed}/${plan.steps.length} 项已完成`),
        el('time', 'muted', new Date(plan.at).toLocaleString()),
      );
      card.append(summary);
      card.append(
        el(
          'p',
          'footnote',
          `${plan.current ? '最近一轮' : '历史轮次'} · ${{ codex: 'Codex', claude: 'Claude Code', opencode: 'OpenCode', traecli: 'TRAE CLI', agy: 'Antigravity CLI' }[plan.source]}${plan.archived ? ' · 重置前历史' : ''}`,
        ),
      );
      if (plan.explanation) card.append(el('p', 'agent-plan-explanation', plan.explanation));
      const items = el('ol', 'agent-plan-steps');
      for (const step of steps) {
        const stale = step.status === 'in_progress' && plan.runStatus !== 'running',
          item = el('li', `agent-plan-step ${step.status}${stale ? ' stale' : ''}`);
        item.append(
          el('span', 'plan-step-status', stale ? '上次进行中' : planStatusLabels[step.status]),
          el('span', 'plan-step-text', step.text),
        );
        items.append(item);
      }
      card.append(items);
      if (!plan.steps.length) card.append(el('p', 'footnote', 'Agent 已清空此轮待办。'));
      if (plan.runStatus === 'completed' && (plan.counts.pending || plan.counts.in_progress))
        card.append(el('p', 'footnote', '本轮已结束，列表仍有未完成步骤；未自动改为已完成。'));
      cards.push(card);
    }
    if (!cards.length)
      cards.push(
        el(
          'p',
          'empty-inline',
          plans.length
            ? '当前筛选下没有待办。'
            : '尚无已采集的待办。Agent 上报执行计划后会自动显示；旧版未采集的列表不会自动补回。',
        ),
      );
    list.replaceChildren(...cards);
    more.hidden = !cursor;
  }
  async function load(append = false) {
    if (!session || loading) return;
    loading = true;
    const id = session,
      version = generation;
    refresh.disabled = true;
    more.disabled = true;
    try {
      const data = await api(
        `/sessions/${id}/todos?limit=10${append && cursor ? `&before=${cursor}` : ''}`,
      );
      if (version !== generation || id !== session) return;
      if (!data.supported) {
        note.textContent = '当前 Agent 未提供待办能力。';
        plans = [];
        currentRun = undefined;
        cursor = undefined;
        render();
        return;
      }
      const merged = new Map((append || older ? plans : []).map((p) => [p.runId, p]));
      for (const plan of data.plans) merged.set(plan.runId, plan);
      plans = [...merged.values()].sort((a, b) => b.eventId - a.eventId);
      currentRun = data.currentRun;
      if (append || !older) cursor = data.nextBefore;
      if (append) older = true;
      const next = JSON.stringify([plans, currentRun, filter, cursor]);
      if (next !== signature) {
        signature = next;
        render();
      }
      note.textContent = data.note || '';
    } catch {
      if (version === generation)
        note.textContent = '待办加载失败，已保留现有列表。请点击刷新重试。';
    } finally {
      if (version === generation) {
        loading = false;
        refresh.disabled = false;
        more.disabled = false;
      }
    }
  }
  for (const [value, label] of [
    ['all', '全部'],
    ['in_progress', '进行中'],
    ['pending', '待处理'],
    ['completed', '已完成'],
    ['cancelled', '已取消'],
  ]) {
    const b = el('button', '', label);
    b.type = 'button';
    b.dataset.status = value;
    b.onclick = () => {
      filter = value;
      signature = '';
      render();
    };
    filters.append(b);
  }
  refresh.onclick = () => void load();
  more.onclick = () => void load(true);
  return {
    refresh(id) {
      if (session !== id) {
        generation++;
        session = id;
        loading = false;
        plans = [];
        currentRun = undefined;
        cursor = undefined;
        older = false;
        filter = 'all';
        signature = '';
        expanded.clear();
        note.textContent = '正在读取待办…';
        render();
      }
      void load();
    },
    hide() {
      generation++;
      session = undefined;
      loading = false;
    },
  };
}

// The same backend presentation is used by chat cards and this panel. Render
// every value as text, including model names and historical source metadata.
export function createTokenUsage({ api }) {
  const $ = (id) => document.getElementById(id);
  const element = (tag, text, className) => {
    const node = document.createElement(tag);
    if (text !== undefined) node.textContent = text;
    if (className) node.className = className;
    return node;
  };
  let target,
    generation = 0,
    loading = false,
    cursor,
    signature = '',
    runs = [],
    older = false,
    currentNativeId,
    resets = 0,
    relays = 0;
  const time = (at) => (at === undefined ? '未上报' : new Date(at).toLocaleString());
  const shortTime = (at) => {
    if (at === undefined) return '未上报';
    const d = new Date(at),
      now = new Date(),
      pad = (n) => String(n).padStart(2, '0');
    const clock = `${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
    if (
      d.getFullYear() === now.getFullYear() &&
      d.getMonth() === now.getMonth() &&
      d.getDate() === now.getDate()
    )
      return clock;
    const md = `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    return d.getFullYear() === now.getFullYear() ? md : `${d.getFullYear()}-${md}`;
  };
  const status = (run) =>
    ({ running: '执行中', completed: '已完成', interrupted: '已中断', failed: '失败' })[run.status];
  const metricItem = (label, shortVal, exactVal, titlePrefix = '') => {
    const item = element('div', undefined, 'usage-kv');
    item.append(element('span', label));
    const strong = element('strong', shortVal, shortVal === '未上报' ? 'is-empty' : undefined);
    if (exactVal && exactVal !== '未上报') strong.title = `${titlePrefix}${exactVal}`;
    item.append(strong);
    return item;
  };
  const buildCard = ({
    title,
    badgeText,
    badgeClass,
    totalText,
    totalExact,
    empty,
    primary,
    breakdown,
    hint,
  }) => {
    const card = element('section', undefined, `usage-card${primary ? ' is-primary' : ''}`);
    const head = element('div', undefined, 'usage-card-head');
    const titleBox = element('div', undefined, 'usage-card-title');
    titleBox.append(element('span', title));
    if (badgeText) titleBox.append(element('span', badgeText, badgeClass));
    const totalEl = element('strong', totalText, `usage-total${empty ? ' is-empty' : ''}`);
    if (totalExact && totalExact !== '未上报') totalEl.title = `精确值：${totalExact} tokens`;
    head.append(titleBox, totalEl);
    card.append(head);

    const grid = element('div', undefined, 'usage-grid');
    const s = breakdown.short ?? breakdown;
    const cacheReadText =
      s.cacheRead !== '未上报' && breakdown.cacheRatio && breakdown.cacheRatio !== '未上报'
        ? `${s.cacheRead} (${breakdown.cacheRatio})`
        : s.cacheRead;
    grid.append(
      metricItem('输入', s.input, breakdown.input, '精确输入（含缓存）：'),
      metricItem('输出', s.output, breakdown.output, '精确输出（含思考）：'),
      metricItem('缓存读取', cacheReadText, breakdown.cacheRead, '精确缓存读取：'),
      metricItem('缓存写入', s.cacheWrite, breakdown.cacheWrite, '精确缓存写入：'),
    );
    if (s.reasoning && s.reasoning !== '未上报')
      grid.append(
        metricItem('思考明细', s.reasoning, breakdown.reasoning, '精确思考（已含于输出）：'),
      );
    card.append(grid);
    if (hint) card.append(element('p', hint, 'usage-hint'));
    return card;
  };
  const draw = (info) => {
    currentNativeId = info.currentNativeId;
    resets = info.resets ?? 0;
    relays = info.relays ?? 0;
    const changes = [resets ? `${resets} 次重置` : '', relays ? `${relays} 次接力` : '']
      .filter(Boolean)
      .join(' · ');
    const compactions = info.compactions ?? 0;
    const sub = info.subtree;
    const scopeEl = $('token-usage-scope');
    if (scopeEl) {
      scopeEl.textContent = info.totalScopeShort ?? info.cumulative.scope;
      scopeEl.className = `usage-badge${info.cumulative.partial ? ' is-warn' : ''}`;
      scopeEl.title = info.cumulative.scope;
      scopeEl.hidden = false;
    }
    const lifecycleEl = $('token-usage-lifecycle');
    if (lifecycleEl) {
      const tags = [
        resets > 0 ? `重置 ${resets} 次` : '',
        relays > 0 ? `接力 ${relays} 次` : '',
        compactions > 0 ? `压缩 ${compactions} 次` : '',
        sub ? `含 ${sub.descendantCount} 个子任务` : '',
      ].filter(Boolean);
      if (tags.length) {
        lifecycleEl.textContent = tags.join(' · ');
        lifecycleEl.className = 'usage-badge is-muted';
        lifecycleEl.hidden = false;
      } else {
        lifecycleEl.textContent = '';
        lifecycleEl.hidden = true;
      }
    }
    const ctxText = info.contextShort
      ? `${info.contextShort}${info.contextKindLabel ? `（${info.contextKindLabel}）` : ''}`
      : info.context;
    const ctxEl = $('token-usage-context');
    ctxEl.textContent = `当前上下文：${ctxText}`;
    ctxEl.title = info.context;
    const ctxMeta = $('token-usage-context-meta');
    if (ctxMeta) {
      ctxMeta.textContent = info.contextAt === undefined ? '' : `采样 ${shortTime(info.contextAt)}`;
      ctxMeta.title = info.contextAt === undefined ? '' : time(info.contextAt);
    }
    const progressEl = $('token-usage-progress');
    if (progressEl) {
      if (typeof info.contextPercent === 'number') {
        const pct = Math.min(100, Math.max(0, info.contextPercent));
        const fill = element(
          'div',
          undefined,
          `usage-bar-fill${pct >= 90 ? ' danger' : pct >= 75 ? ' warn' : ''}`,
        );
        if (fill.style) fill.style.width = `${pct.toFixed(1)}%`;
        progressEl.replaceChildren(fill);
        progressEl.hidden = false;
      } else {
        progressEl.replaceChildren();
        progressEl.hidden = true;
      }
    }
    const noteEl = $('token-usage-note');
    const latestAt = info.taskCumulative?.at ?? info.cumulative.at ?? info.contextAt;
    noteEl.textContent =
      latestAt !== undefined
        ? `更新于 ${shortTime(latestAt)}${info.since ? ` · 自 ${shortTime(info.since)} 起采集` : ''}`
        : info.since
          ? `自 ${shortTime(info.since)} 起采集`
          : info.cumulative.scope;
    noteEl.title = `上下文采样 ${time(info.contextAt)} · ${info.cumulative.scope} · 累计采样 ${time(info.cumulative.at)}${info.since ? ` · 自 ${time(info.since)} 起采集` : ''}`;

    const roundTotalText = info.currentRound.hasValue
      ? (info.currentRound.short?.total ?? info.currentRound.total)
      : info.currentRound.status === 'running'
        ? '等待上报'
        : '历史未采集';
    const roundBadge = info.currentRound.runId
      ? info.currentRound.status === 'running'
        ? '执行中'
        : info.currentRound.partial
          ? '部分统计'
          : '已确认'
      : undefined;
    const roundBadgeClass = info.currentRound.runId
      ? `record-status ${info.currentRound.status === 'running' ? 'running' : info.currentRound.partial ? 'pending' : 'completed'}`
      : undefined;
    const taskCum = info.taskCumulative ?? info.cumulative;
    const cards = element('div', undefined, 'usage-cards');
    const sessionCard = buildCard({
      title: resets > 0 || relays > 0 || sub ? '当前会话' : '会话累计',
      badgeText:
        resets > 0 || relays > 0
          ? '当前原生上下文'
          : info.cumulative.partial
            ? '部分统计'
            : compactions > 0
              ? `已压缩 ${compactions} 次`
              : undefined,
      badgeClass:
        resets > 0 || relays > 0
          ? 'usage-badge is-muted'
          : info.cumulative.partial
            ? 'record-status pending'
            : 'usage-badge is-muted',
      totalText: info.cumulative.hasValue
        ? (info.cumulative.short?.total ?? info.cumulative.total)
        : '未上报',
      totalExact: info.cumulative.total,
      empty: !info.cumulative.hasValue,
      breakdown: info.cumulative,
      hint: info.cumulative.note,
    });
    const roundCard = buildCard({
      title: info.currentRound.label,
      badgeText: roundBadge,
      badgeClass: roundBadgeClass,
      totalText: roundTotalText,
      totalExact: info.currentRound.total,
      empty: !info.currentRound.hasValue,
      breakdown: info.currentRound,
      hint: info.currentRound.reason ?? info.currentRound.note,
    });
    if (sub) {
      const subBadge = `含 ${sub.descendantCount} 个子任务${sub.recordedDescendants < sub.descendantCount ? `（${sub.recordedDescendants}/${sub.descendantCount} 已采集）` : ''}`;
      const subHint = [
        `本任务 ${taskCum.short?.total ?? taskCum.total} + 子任务 ${sub.childrenTotal.short?.total ?? sub.childrenTotal.total}`,
        sub.total.note,
      ]
        .filter(Boolean)
        .join('；');
      const taskHint =
        resets > 0 || relays > 0
          ? [
              `当前会话 ${info.cumulative.hasValue ? (info.cumulative.short?.total ?? info.cumulative.total) : '未上报'} + 历史重置 ${taskCum.archivedShort ?? taskCum.archivedTotal}`,
              taskCum.note,
            ]
              .filter(Boolean)
              .join('；')
          : taskCum.note;
      cards.append(
        buildCard({
          title: '含子任务总计',
          badgeText: subBadge,
          badgeClass: sub.partial ? 'record-status pending' : 'usage-badge',
          totalText: sub.total.hasValue ? (sub.total.short?.total ?? sub.total.total) : '未上报',
          totalExact: sub.total.total,
          empty: !sub.total.hasValue,
          primary: true,
          breakdown: sub.total,
          hint: subHint,
        }),
        buildCard({
          title: resets > 0 || relays > 0 ? '本任务累计' : '本任务自身',
          badgeText:
            resets > 0 || relays > 0
              ? `含 ${changes}`
              : compactions > 0
                ? `已压缩 ${compactions} 次`
                : taskCum.partial
                  ? '部分统计'
                  : undefined,
          badgeClass: taskCum.partial ? 'record-status pending' : 'usage-badge is-muted',
          totalText: taskCum.hasValue ? (taskCum.short?.total ?? taskCum.total) : '未上报',
          totalExact: taskCum.total,
          empty: !taskCum.hasValue,
          breakdown: taskCum,
          hint: taskHint,
        }),
      );
      if (resets > 0 || relays > 0) cards.append(sessionCard);
      cards.append(roundCard);
    } else if (resets > 0 || relays > 0) {
      const taskHint = [
        `当前会话 ${info.cumulative.hasValue ? (info.cumulative.short?.total ?? info.cumulative.total) : '未上报'} + 历史重置 ${taskCum.archivedShort ?? taskCum.archivedTotal}`,
        taskCum.note,
      ]
        .filter(Boolean)
        .join('；');
      cards.append(
        buildCard({
          title: '本任务累计',
          badgeText: `含 ${changes}${compactions > 0 ? ` · ${compactions} 次压缩` : ''}`,
          badgeClass: taskCum.partial ? 'record-status pending' : 'usage-badge',
          totalText: taskCum.hasValue ? (taskCum.short?.total ?? taskCum.total) : '未上报',
          totalExact: taskCum.total,
          empty: !taskCum.hasValue,
          primary: true,
          breakdown: taskCum,
          hint: taskHint,
        }),
        sessionCard,
        roundCard,
      );
    } else {
      cards.append(sessionCard, roundCard);
    }
    $('token-usage-summary').replaceChildren(cards);

    const cols = [
      { title: info.currentRound.label, data: info.currentRound },
      { title: '当前会话', data: info.cumulative },
    ];
    if (resets > 0 || relays > 0) cols.push({ title: '本任务累计', data: taskCum });
    if (sub) cols.push({ title: '含子任务总计', data: sub.total });
    const table = element('table', undefined, 'usage-table');
    const header = element('thead'),
      row = element('tr');
    for (const title of ['指标（精确值）', ...cols.map((c) => c.title)])
      row.append(element('th', title));
    header.append(row);
    table.append(header);
    const body = element('tbody');
    for (const [label, key] of [
      ['合计', 'total'],
      ['输入（含缓存）', 'input'],
      ['输出（含思考）', 'output'],
      ['缓存读取', 'cacheRead'],
      ['缓存写入', 'cacheWrite'],
      ['思考明细', 'reasoning'],
      ['缓存读取占输入', 'cacheRatio'],
    ]) {
      const tr = element('tr');
      tr.append(element('th', label));
      for (const col of cols) {
        const val = col.data[key];
        tr.append(element('td', val, val === '未上报' ? 'is-empty' : undefined));
      }
      body.append(tr);
    }
    const foot = element('tr');
    foot.append(
      element('th', '统计状态'),
      element(
        'td',
        info.currentRound.runId
          ? `${info.currentRound.status === 'running' ? '执行中' : '已结束'} · ${info.currentRound.partial ? '部分统计 / 等待确认' : '已确认'}${info.currentRound.reason ? ` · ${info.currentRound.reason}` : ''}`
          : '历史未采集',
      ),
      element('td', info.cumulative.scope),
    );
    if (resets > 0 || relays > 0) foot.append(element('td', taskCum.scope));
    if (sub)
      foot.append(
        element(
          'td',
          `含 ${sub.descendantCount} 子任务（${sub.recordedDescendants}/${sub.descendantCount} 已采集）`,
        ),
      );
    body.append(foot);
    table.append(body);
    const tableWrap = $('token-usage-table');
    if (tableWrap) tableWrap.replaceChildren(table);

    const childrenEl = $('token-usage-children');
    if (childrenEl) {
      if (sub?.children?.length) {
        const wrap = element('div', undefined, 'usage-children');
        wrap.append(
          element(
            'p',
            `子任务消耗明细（${sub.descendantCount} 个子任务，子任务合计 ${sub.childrenTotal.short?.total ?? sub.childrenTotal.total}）`,
            'usage-children-title',
          ),
        );
        for (const child of sub.children) {
          const item = element('div', undefined, 'usage-child-row');
          if (item.style && child.depth > 1)
            item.style.paddingLeft = `${Math.min(child.depth - 1, 4) * 14}px`;
          const head = element('div', undefined, 'usage-child-head');
          const titleBox = element('div', undefined, 'usage-child-title');
          titleBox.append(element('strong', child.title), element('span', child.agent, 'tag'));
          if (child.resets > 0 || child.relays > 0)
            titleBox.append(
              element(
                'span',
                `${child.resets || 0} 次重置 · ${child.relays || 0} 次接力`,
                'usage-badge is-muted',
              ),
            );
          if (child.compactions > 0)
            titleBox.append(
              element('span', `压缩 ${child.compactions} 次`, 'usage-badge is-muted'),
            );
          if (child.partial) titleBox.append(element('span', '部分统计', 'usage-badge is-warn'));
          const totalEl = element(
            'span',
            child.task.hasValue ? (child.task.short?.total ?? child.task.total) : '未上报',
            `usage-child-total${child.task.hasValue ? '' : ' is-empty'}`,
          );
          if (child.task.hasValue) totalEl.title = `精确合计：${child.task.total} tokens`;
          head.append(titleBox, totalEl);
          item.append(head);
          const metaText = child.task.hasValue
            ? `入 ${child.task.short?.input ?? child.task.input} / 出 ${child.task.short?.output ?? child.task.output}${child.resets > 0 || child.relays > 0 ? ` · 当前会话 ${child.session.hasValue ? (child.session.short?.total ?? child.session.total) : '未上报'}` : ''}`
            : '尚未采集用量';
          const metaEl = element('p', metaText, 'usage-child-meta');
          if (child.task.hasValue)
            metaEl.title = `精确：输入 ${child.task.input} · 输出 ${child.task.output} · 缓存读取 ${child.task.cacheRead} · 缓存写入 ${child.task.cacheWrite}`;
          item.append(metaEl);
          wrap.append(item);
        }
        childrenEl.replaceChildren(wrap);
      } else {
        childrenEl.replaceChildren();
      }
    }

    const dl = element('dl', undefined, 'usage-facts');
    let caliber;
    for (const f of info.details) {
      if (f.label === '用量口径') {
        caliber = f.value;
        continue;
      }
      dl.append(element('dt', f.label), element('dd', f.value));
    }
    const detailNodes = [dl];
    if (caliber) detailNodes.push(element('p', `口径说明：${caliber}`, 'usage-caliber'));
    $('token-usage-detail').replaceChildren(...detailNodes);
  };
  const drawRuns = () => {
    const nodes = runs.map((run) => {
      const item = element('section', undefined, 'usage-run');
      const head = element('div', undefined, 'usage-run-head');
      const titleBox = element('div', undefined, 'usage-run-title');
      titleBox.append(
        element('strong', run.kind === 'compact' ? '压缩' : '对话轮次'),
        element(
          'span',
          status(run),
          `record-status ${run.status === 'interrupted' ? 'pending' : run.status}`,
        ),
      );
      if (run.partial) titleBox.append(element('span', '部分统计', 'usage-badge is-warn'));
      if (
        (run.nativeId && currentNativeId && run.nativeId !== currentNativeId) ||
        ((resets > 0 || relays > 0) && !currentNativeId && run.nativeId)
      )
        titleBox.append(element('span', '已重置上下文', 'usage-badge is-muted'));
      titleBox.append(element('span', shortTime(run.sampledAt ?? run.startedAt), 'footnote'));
      head.append(titleBox);
      if (run.information) {
        const totalEl = element(
          'span',
          run.information.short?.total ?? run.information.total,
          'usage-run-total',
        );
        totalEl.title = `精确合计：${run.information.total}`;
        head.append(totalEl);
      }
      item.append(head);
      if (run.information) {
        const s = run.information.short ?? run.information;
        const metrics = element('div', undefined, 'usage-run-metrics');
        const chip = (label, val, exact) => {
          const span = element(
            'span',
            undefined,
            `usage-chip${val === '未上报' ? ' is-empty' : ''}`,
          );
          span.append(element('span', label), element('strong', val));
          if (exact && exact !== '未上报') span.title = `精确：${exact}`;
          return span;
        };
        metrics.append(
          chip('输入', s.input, run.information.input),
          chip('输出', s.output, run.information.output),
          chip('缓存读', s.cacheRead, run.information.cacheRead),
          chip('缓存写', s.cacheWrite, run.information.cacheWrite),
        );
        if (s.reasoning && s.reasoning !== '未上报')
          metrics.append(chip('思考', s.reasoning, run.information.reasoning));
        item.append(metrics);
      } else {
        item.append(
          element(
            'p',
            run.status === 'running' ? '等待本轮上报' : '未采集到可靠用量',
            'usage-hint is-empty',
          ),
        );
      }
      const metaParts = [
        run.actualModel ? `模型 ${run.actualModel}` : undefined,
        run.reason,
        `轮次 ${run.runId.slice(0, 8)}`,
      ].filter(Boolean);
      const meta = element('p', metaParts.join(' · '), 'usage-run-meta');
      meta.title = `轮次 ${run.runId}${run.nativeId ? ` · 原生会话 ${run.nativeId}` : ''}`;
      item.append(meta);
      return item;
    });
    $('token-usage-runs').replaceChildren(
      ...(nodes.length ? nodes : [element('p', '历史逐轮用量尚未采集', 'footnote')]),
    );
    $('token-usage-more').hidden = !cursor;
  };
  const load = async (append = false) => {
    if (!target || loading) return;
    const id = target,
      version = generation;
    loading = true;
    try {
      const data = await api(
        `/sessions/${id}/usage?limit=20${append && cursor ? `&before=${cursor}` : ''}`,
      );
      if (id !== target || version !== generation) return;
      const next = JSON.stringify(data.tokenInformation);
      if (next !== signature) {
        signature = next;
        draw(data.tokenInformation);
      }
      runs = append
        ? [...runs, ...data.runs]
        : older
          ? [...new Map([...runs, ...data.runs].map((r) => [r.runId, r])).values()].sort(
              (a, b) => b.cursor - a.cursor,
            )
          : data.runs;
      if (append) older = true;
      if (!older || append) cursor = data.nextBefore;
      drawRuns();
    } catch (error) {
      if (id === target && version === generation) {
        signature = '';
        $('token-usage-note').textContent = `用量读取失败：${error.message}`;
      }
    } finally {
      if (version === generation) loading = false;
    }
  };
  $('token-usage-refresh').onclick = () => {
    older = false;
    void load();
  };
  $('token-usage-more').onclick = () => void load(true);
  return {
    refresh(id) {
      if (id !== target) {
        target = id;
        generation++;
        loading = false;
        cursor = undefined;
        runs = [];
        older = false;
        signature = '';
        currentNativeId = undefined;
        ((resets = 0), (relays = 0));
        $('token-usage-context').textContent = '正在读取当前会话用量…';
        $('token-usage-context').title = '';
        const ctxMeta = $('token-usage-context-meta');
        if (ctxMeta) {
          ctxMeta.textContent = '';
          ctxMeta.title = '';
        }
        const scopeEl = $('token-usage-scope');
        if (scopeEl) {
          scopeEl.textContent = '';
          scopeEl.hidden = true;
        }
        const lifecycleEl = $('token-usage-lifecycle');
        if (lifecycleEl) {
          lifecycleEl.textContent = '';
          lifecycleEl.hidden = true;
        }
        const progressEl = $('token-usage-progress');
        if (progressEl) {
          progressEl.replaceChildren();
          progressEl.hidden = true;
        }
        $('token-usage-note').textContent = '';
        $('token-usage-note').title = '';
        $('token-usage-summary').replaceChildren();
        const tableWrap = $('token-usage-table');
        if (tableWrap) tableWrap.replaceChildren();
        const childrenEl = $('token-usage-children');
        if (childrenEl) childrenEl.replaceChildren();
        $('token-usage-runs').replaceChildren();
        $('token-usage-detail').replaceChildren();
        $('token-usage-more').hidden = true;
        $('token-usage-history').open = false;
      }
      if (id) void load();
    },
  };
}
