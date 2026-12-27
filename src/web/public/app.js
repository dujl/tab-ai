import { createDraftStore } from '/workbench-extras.js';
import { createSseClient } from '/sse-client.js';
import { collectAttentionItems, handleDrawerKey } from '/approval-drawer.js';
import { riskLabels } from '/approval-labels.js';
import { confirmAction } from './action-dialog.js';
import {
  createConsole,
  taskCreationKey,
  sessionDisplayTitle,
  createExecutionRecords,
  createAgentPlans,
  createTokenUsage,
  showReportDocument,
  showToolDetail,
} from '/dashboard.js';
import { renderMarkdown } from '/markdown.js';
import { showAgentRelay, relayInputHint } from '/agent-relay.js';
import {
  createApprovalPolicySaver,
  permissionModes,
  permissionBoundaries,
  allowedBoundaries,
  permissionPreview,
  permissionLabel,
  permissionReceipt,
  recommendNativeReview,
  approvalReason,
  updateApprovalPolicyNotice,
  supportedApprovalOptions,
  futureTurnPresets,
  savedNotice,
} from '/approval-policy-save.js';
import { preserveConversationScroll, createTranscriptPatch } from '/transcript-scroll.js';
import {
  taskRecoveryState,
  recoveryTarget,
  reconciliationTarget,
  taskEventText,
  completedTaskActions,
  childLaunch,
  composerState,
  composerButtonLabel,
  createRecoveryEvidenceDrafts,
} from '/workbench.js';
const $ = (id) => document.getElementById(id);
const daily = location.pathname === '/work';
$('connection-host').textContent = location.host;
const connection = document.querySelector('.connection');
document.addEventListener('pointerdown', (e) => {
  if (!connection.contains(e.target)) connection.open = false;
});
connection.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') connection.open = false;
});
function syncConnection(channels) {
  $('connection-dot').className = '';
  $('connection-label').textContent = '已连接服务器';
  $('connection-sync').textContent = '最近同步 · ' + new Date().toLocaleTimeString('zh-CN');
  if (!channels) return;
  $('connection-bots').replaceChildren(
    ...channels.map((c) => {
      const status =
        { starting: '连接中', ready: '连接已启动', reconnecting: '重连中', error: '连接异常' }[
          c.connection?.state
        ] || '状态未知';
      const row = document.createElement('div');
      row.textContent = (c.displayName || c.id) + ' · ' + status;
      return row;
    }),
  );
  if (!channels.length) $('connection-bots').textContent = '未配置 Bot';
}
const labels = {
  idle: '空闲',
  running: '运行中',
  waiting: '等待确认',
  interrupted: '已中断',
  error: '发生错误',
  detached: '原生终端中',
  closed: '已归档',
};
const platformNames = {
  local: '本地',
  lark: '飞书',
  dingtalk: '钉钉',
  wecom: '企业微信',
  wechat: '微信',
};
let token =
  new URLSearchParams(location.hash.slice(1)).get('token') ||
  sessionStorage.getItem('tab-ai-token') ||
  '';
if (location.hash) history.replaceState(null, '', location.pathname + location.search);
if (token) sessionStorage.setItem('tab-ai-token', token);
let state,
  selected,
  interactionSignature = '',
  polling = false,
  refreshQueued = false;
let settingsTarget,
  settingsData,
  settingsLoading = false,
  workspaceTarget;
let maintenanceTarget,
  maintenanceRevision,
  maintenanceMode,
  maintenanceGeneration = 0;
let transcriptCursor,
  transcriptStage = '',
  transcriptStageOptions = '',
  transcriptLoaded = false,
  transcriptAfter = 0,
  transcriptUpdatedAfter = 0,
  transcriptMinId,
  transcriptController = new AbortController();
const transcriptRows = new Map();
function resetTranscript() {
  transcriptController.abort();
  transcriptController = new AbortController();
  transcriptRows.clear();
  transcriptMinId = transcriptCursor = undefined;
  transcriptAfter = transcriptUpdatedAfter = 0;
  transcriptLoaded = false;
  $('messages').replaceChildren();
}
$('transcript-stage').onchange = () => {
  transcriptStage = $('transcript-stage').value;
  resetTranscript();
  void refresh();
};
function mergeTranscript(events) {
  for (const event of events) {
    const previous = transcriptRows.get(event.id);
    if (previous && previous.at === event.at && previous.text === event.text) continue;
    transcriptRows.set(event.id, event);
    transcriptMinId = Math.min(transcriptMinId ?? event.id, event.id);
    transcriptAfter = Math.max(transcriptAfter, event.id);
  }
}
async function transcriptPage(id, params, signal) {
  if (transcriptStage) params.set('stage', transcriptStage);
  const query = params.toString();
  try {
    return await api(
      `/sessions/${id}/transcript${query ? '?' + query : ''}`,
      undefined,
      AbortSignal.any([signal, AbortSignal.timeout(15000)]),
    );
  } catch (error) {
    if (signal.aborted) return;
    if (error.status !== 404 || params.has('before')) throw error;
    try {
      return {
        events: await api(
          `/sessions/${id}/events`,
          undefined,
          AbortSignal.any([signal, AbortSignal.timeout(15000)]),
        ),
      };
    } catch (fallbackError) {
      if (!signal.aborted) throw fallbackError;
    }
  }
}
async function refreshTranscript(id) {
  const { signal } = transcriptController;
  const params = new URLSearchParams();
  if (transcriptAfter) {
    params.set('after', String(transcriptAfter));
    params.set('updatedAfter', String(transcriptUpdatedAfter));
    params.set('minId', String(transcriptMinId));
  }
  const page = await transcriptPage(id, params, signal);
  if (signal.aborted) return;
  if (!transcriptLoaded) transcriptCursor = page.nextBefore;
  const changes = [...page.events];
  // One stream notification can cover more than a page of edits and appends.
  // Keep the first page's time watermark so concurrent edits aren't skipped.
  let rows = page.events;
  while (rows.length === 240 && page.maxAt !== undefined) {
    const last = rows.at(-1).id;
    params.set('minId', String(last + 1));
    params.set('after', String(Math.max(transcriptAfter, last)));
    const next = await transcriptPage(id, params, signal);
    if (signal.aborted) return;
    rows = next.events;
    changes.push(...rows);
  }
  mergeTranscript(changes);
  transcriptUpdatedAfter = Math.max(transcriptUpdatedAfter, page.maxAt ?? 0);
  if (!transcriptLoaded || changes.length)
    renderEvents([...transcriptRows.values()].sort((a, b) => a.id - b.id));
  transcriptLoaded = true;
}
let draftStorage;
try {
  draftStorage = window.localStorage;
} catch {}
const drafts = createDraftStore({ storage: draftStorage }),
  sending = new Set();
const unconfirmedInputs = new Map();
const draftVersions = new Map(),
  queuedInputs = new Set();
const selectedNode = (id) => state?.taskNodes?.find((n) => n.sessionId === id);
function updateSendLabel() {
  const action = $('composer').dataset.recoveryAction;
  const label = sending.has(selected)
    ? '提交中…'
    : $('composer').dataset.steerRunId
      ? '追加'
      : composerButtonLabel(action, $('prompt').value);
  if ($('send').textContent !== label) $('send').textContent = label;
}
$('prompt').addEventListener('input', () => {
  updateSendLabel();
  if (!selected) return;
  drafts.set(selected, $('prompt').value);
  if (lastChild?.parent === selected) $('child-dismiss').click();
  const child = childDrafts.get(selected);
  if (child?.error) {
    child.error = '';
    $('child-error').hidden = true;
  }
  if (!$('prompt').value.trim()) draftVersions.delete(selected);
  else if (!draftVersions.has(selected))
    draftVersions.set(selected, selectedNode(selected)?.inputVersion);
});
const approvalPolicyFeedback = new Map();
const taskRecoverySaving = new Set(),
  taskRecoveryFeedback = new Map();
const taskRecoveryRequests = new Map();
const recoveryEvidenceDrafts = createRecoveryEvidenceDrafts();
function recoveryValidation(message = '') {
  const field = $('task-recovery-evidence');
  field.setAttribute('aria-invalid', String(!!message));
  $('task-recovery-validation').hidden = !message;
  $('task-recovery-validation').textContent = message;
  if (message) {
    field.focus();
    field.scrollIntoView({ block: 'nearest' });
  }
}
$('task-recovery-evidence').oninput = () => {
  recoveryEvidenceDrafts.save($('task-recovery-evidence').value);
  recoveryValidation();
};
let shownError, pollingError;

function node(tag, className, text) {
  const element = document.createElement(tag);
  if (className) element.className = className;
  if (text !== undefined) element.textContent = text;
  return element;
}
function showError(error) {
  shownError = error;
  $('error').textContent = error.message || String(error);
  $('error').hidden = false;
}
let stateCache;
async function api(path, data, signal, method = data === undefined ? 'GET' : 'POST') {
  const requestToken = token;
  try {
    const response = await fetch(`/api${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        ...(path === '/state' && data === undefined && stateCache?.token === token
          ? { 'If-None-Match': stateCache.etag }
          : {}),
      },
      ...(data === undefined ? {} : { body: JSON.stringify(data) }),
      signal: signal ?? (data === undefined ? AbortSignal.timeout(15_000) : undefined),
    });
    if (requestToken !== token) throw new Error('访问令牌已更换，请重试。');
    if (response.status === 401) {
      disconnect();
      if (!$('auth-dialog').open) $('auth-dialog').showModal();
      throw new Error('访问令牌无效，请从本机终端获取。');
    }
    if (response.status === 304 && path === '/state' && stateCache?.token === token)
      return stateCache.value;
    const result = await response.json();
    if (path === '/state' && response.ok && token === requestToken)
      stateCache = { token, etag: response.headers.get('etag'), value: result };
    if (!response.ok)
      throw Object.assign(new Error(result.error || '请求失败'), {
        status: response.status,
        unconfirmedSteer: result.unconfirmedSteer,
      });
    return result;
  } catch (error) {
    if (error instanceof TypeError || ['TimeoutError', 'AbortError'].includes(error.name))
      throw Object.assign(
        new Error(
          data === undefined
            ? '暂时无法连接服务，请检查网络或服务状态。'
            : '连接中断，操作结果尚未确认。请先查看当前状态，避免重复提交。',
        ),
        { network: true },
      );
    throw error;
  }
}
function safe(fn) {
  return (...args) =>
    Promise.resolve()
      .then(() => fn(...args))
      .catch(showError);
}
async function apiBlob(path, { signal, timeoutMs = 120_000 } = {}) {
  const timeout = AbortSignal.timeout(timeoutMs);
  const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
  const response = await fetch(`/api${path}`, {
    method: 'GET',
    headers: { Authorization: `Bearer ${token}` },
    signal: combined,
  });
  if (response.status === 401) {
    if (!$('auth-dialog').open) $('auth-dialog').showModal();
    throw new Error('访问令牌无效，请从本机终端获取。');
  }
  if (!response.ok) {
    let message = '文件加载失败';
    try {
      const result = await response.json();
      if (result?.error) message = result.error;
    } catch {}
    throw Object.assign(new Error(message), { status: response.status });
  }
  return response.blob();
}
function triggerBlobDownload(blob, filename) {
  const url = URL.createObjectURL(blob),
    link = document.createElement('a');
  link.href = url;
  link.download = filename || 'download';
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
function clearSubmittedDraft(id, draft) {
  if ((selected === id ? $('prompt').value : drafts.get(id)) !== draft) return;
  if (selected === id) $('prompt').value = '';
  drafts.clear(id);
  draftVersions.delete(id);
}

// Each session keeps its own destination when navigating between drafts.
const childDrafts = new Map();
let lastChild;
function renderChildComposer(session, task, record) {
  if (!daily) return;
  const id = session.id,
    draft = childDrafts.get(id);
  const unavailable =
    !record?.capabilities?.canCreateChild ||
    ['closed', 'detached'].includes(session.status) ||
    ['paused', 'cancelled', 'blocked'].includes(task?.state) ||
    session.pendingInitialTask !== undefined ||
    !!session.operation;
  $('child-new').hidden = unavailable;
  $('child-new').disabled = sending.has(id) || $('composer').dataset.configLocked === 'true';
  $('child-new').setAttribute('aria-expanded', String(!!draft));
  $('composer').dataset.child = String(!!draft);
  $('child-heading').hidden = $('child-tools').hidden = !draft;
  $('child-created').hidden = !!draft || lastChild?.parent !== id;
  $('child-error').hidden = true;
  $('prompt').readOnly = !!draft?.saving;
  if (!draft) {
    $('prompt').removeAttribute('aria-label');
    return;
  }
  $('prompt').setAttribute('aria-label', '子任务目标');
  $('prompt').placeholder = '输入子任务目标，Enter 并行执行，Shift + Enter 换行…';
  $('child-parent').textContent = '属于「' + record?.title + '」';
  $('child-defaults').textContent = $('agent').textContent + ' · 原生配置 · 共享目录';
  $('child-queued').hidden = !state.childStartMode;
  $('child-parallel').textContent = draft.saving === 'parallel' ? '创建中…' : '并行执行 ↗';
  $('child-queued').textContent = draft.saving === 'queued' ? '提交中…' : '排队执行';
  $('child-back').disabled = !!draft.saving;
  const blocked = unavailable || record.key !== draft.parentKey;
  for (const btn of ['child-parallel', 'child-queued', 'child-settings'])
    $(btn).disabled = blocked || !!draft.saving;
  const error = blocked ? '当前任务暂时不能新增子任务，输入内容已保留。' : draft.error;
  $('child-error').textContent = error || '';
  $('child-error').hidden = !error;
}
$('child-new').onclick = safe(() => {
  const parent = selectedNode(selected);
  if (!parent || sending.has(selected) || $('composer').dataset.configLocked === 'true') return;
  childDrafts.set(selected, { key: taskCreationKey(), parentKey: parent.key });
  lastChild = undefined;
  renderState();
  $('prompt').focus();
});
$('child-back').onclick = () => {
  if (childDrafts.get(selected)?.saving) return;
  childDrafts.delete(selected);
  renderState();
  $('prompt').focus();
};
$('composer').addEventListener('keydown', (e) => {
  if (
    e.target === $('prompt') &&
    !e.isComposing &&
    e.keyCode !== 229 &&
    !e.shiftKey &&
    !document.querySelector('dialog[open]')
  ) {
    const queue =
      e.key === 'Tab' &&
      !e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !childDrafts.has(selected) &&
      !$('composer').dataset.recoveryAction &&
      !$('send').disabled &&
      $('prompt').value.trim() &&
      selectedNode(selected)?.capabilities?.canQueueInput;
    if (e.key === 'Enter' || queue) {
      e.preventDefault();
      if (e.repeat) return;
      if (childDrafts.has(selected)) $('child-parallel').click();
      else if (!$('send').disabled)
        $('composer').requestSubmit(queue ? $('queue-send') : $('send'));
      return;
    }
  }
  if (e.key !== 'Escape' || e.isComposing || !childDrafts.has(selected)) return;
  e.preventDefault();
  e.stopPropagation();
  $('child-back').click();
});
$('child-dismiss').onclick = () => {
  lastChild = undefined;
  $('child-created').hidden = true;
};
$('child-open').onclick = () => {
  if (lastChild?.parent !== selected) return;
  const { sessionId, taskId } = lastChild;
  $('child-dismiss').click();
  select(sessionId, taskId, { tab: 'conversation' });
};
function childCreated(id, text, created) {
  childDrafts.delete(id);
  clearSubmittedDraft(id, text);
  if (selected !== id) return;
  lastChild = { parent: id, sessionId: created.sessionId, taskId: created.taskId };
  $('child-open').textContent = created.title + ' ↗';
  renderState();
  $('prompt').focus();
}
async function submitChild(mode) {
  const id = selected,
    draft = childDrafts.get(id),
    text = $('prompt').value;
  if (!draft || draft.saving) return;
  draft.error = '';
  try {
    if ($('composer').dataset.configLocked === 'true') throw Error('请先完成当前会话的配置。');
    if (text.length > 8000) throw Error('子任务目标最多 8000 字，请精简后再提交。');
    if (mode === 'settings') {
      consoleUI.configureChild(id, {
        text,
        key: draft.key,
        created: (created) => childCreated(id, text, created),
      });
      return;
    }
    if (!text.trim()) throw Error('请先填写子任务目标。');
    if (selectedNode(id)?.key !== draft.parentKey) throw Error('任务已变化，请核对后重新创建。');
    draft.saving = mode;
    renderState();
    const created = await api('/task-nodes/' + draft.parentKey + '/children', {
      key: draft.key,
      objective: text,
      ...childLaunch(mode, state.childStartMode),
    });
    childCreated(id, created.objective === text ? text : undefined, created);
    await refresh();
  } catch (error) {
    draft.error = error.message;
    if (selected === id) $('prompt').focus();
  } finally {
    delete draft.saving;
    if (selected === id) renderState();
  }
}
for (const mode of ['settings', 'parallel', 'queued'])
  $('child-' + mode).onclick = safe(() => submitChild(mode));

function setSelected(id) {
  if (selected === id) return;
  scopeConfirmation?.dialog.close();
  recoveryEvidenceDrafts.save($('task-recovery-evidence').value);
  $('task-recovery-evidence').value = '';
  selected = id;
  movedMessage = undefined;
  $('prompt').value = drafts.get(id) || '';
  interactionSignature = '';
  resetTranscript();
  transcriptStage = '';
  transcriptStageOptions = '';
  $('transcript-stage').value = '';
  $('interactions').replaceChildren();
  $('native-info').hidden = true;
}
function select(id, taskId, options) {
  setSelected(id);
  consoleUI.activate(id, taskId, options);
  if (state) {
    renderState();
    renderInteractions();
    consoleUI.render(state);
    refreshUsage();
  }
  void refresh();
}
const warningActions = new Set();
function renderTurnWarning(session, warning) {
  const panel = $('turn-warning');
  panel.hidden = !warning;
  if (!warning) return;
  const clock = (at) => new Date(at).toLocaleTimeString('zh-CN', { hour12: false });
  const detail =
    clock(warning.lastActivityAt) +
    ' ' +
    warning.evidence +
    '。' +
    (warning.processAlive ? '提醒时原生进程仍在，无法确认工作是否推进。' : '') +
    (warning.extended ? '等待已延长。' : '') +
    '若无新进展，' +
    clock(warning.deadlineAt) +
    ' 将中断本轮。远端命令可能仍在执行。';
  if ($('turn-warning-detail').textContent !== detail)
    $('turn-warning-detail').textContent = detail;
  $('extend-wait').hidden = !warning.extendUntil;
  if (warning.extendUntil) $('extend-wait').textContent = '继续等到 ' + clock(warning.extendUntil);
  for (const action of ['extend', 'stop']) {
    const button = $(action + '-wait');
    button.disabled = warningActions.has(warning.id);
    button.onclick = safe(async () => {
      if (selected !== session.id || warningActions.has(warning.id)) return;
      if (action === 'stop') {
        const confirmed = await confirmAction(
          '停止本轮',
          '停止本轮？已执行的操作不会回滚。若要优先执行新消息，请改用消息队列中的“中断并执行”。',
        );
        if (!confirmed) return;
        if (
          selected !== session.id ||
          selectedNode(session.id)?.presentation?.warning?.id !== warning.id
        )
          throw Error('当前轮次或等待提醒已变化，未停止任务。');
      }
      warningActions.add(warning.id);
      button.disabled = true;
      try {
        await api('/sessions/' + session.id + '/turn-warning', { warningId: warning.id, action });
      } finally {
        warningActions.delete(warning.id);
        await refresh();
      }
    });
  }
}
let queueSignature = '';
const updatingQueues = new Set();
const queueEditor = $('queue-edit'),
  queueText = $('queue-edit-text');
let editingMessage, movedMessage;

function queueRequest(sessionId, item, change) {
  return api(`/sessions/${sessionId}/queue`, {
    jobId: item.id,
    revision: item.revision,
    ...change,
  });
}
async function changeQueue(sessionId, item, change) {
  if (selected !== sessionId || updatingQueues.has(sessionId))
    throw Error('会话已切换或正在更新队列，请重新核对。');
  updatingQueues.add(sessionId);
  try {
    await queueRequest(sessionId, item, change);
    if (change.action === 'move' && selected === sessionId) movedMessage = item;
  } finally {
    updatingQueues.delete(sessionId);
    await refresh();
  }
}
async function openQueuedMessage(sessionId, item) {
  if (selected !== sessionId || queueEditor.open) return;
  const edit = { sessionId, item };
  editingMessage = edit;
  $('queue-edit-title').textContent = item.initial ? '编辑排队任务目标' : '编辑排队消息';
  queueText.value = '';
  queueText.disabled = $('queue-edit-save').disabled = true;
  $('queue-edit-error').textContent = '';
  queueEditor.showModal();
  try {
    const text = item.truncated
      ? (await queueRequest(sessionId, item, { action: 'read' })).text
      : item.text;
    if (editingMessage !== edit || !queueEditor.open) return;
    queueText.value = text;
    queueText.disabled = $('queue-edit-save').disabled = false;
    queueText.focus();
    queueText.setSelectionRange(text.length, text.length);
  } catch (error) {
    if (editingMessage === edit) $('queue-edit-error').textContent = error.message;
  }
}
$('queue-edit-cancel').onclick = () => queueEditor.close();
queueEditor.oncancel = (e) => {
  if (editingMessage?.saving) e.preventDefault();
};
queueEditor.onclose = () => {
  editingMessage = undefined;
  queueText.value = '';
};
function setQueueSaving(edit, saving) {
  edit.saving = saving;
  queueText.readOnly = saving;
  $('queue-edit-save').disabled = saving;
  $('queue-edit-cancel').disabled = saving;
}
$('queue-edit-form').onsubmit = async (event) => {
  event.preventDefault();
  const edit = editingMessage;
  if (!edit || edit.saving || queueText.disabled) return;
  if (!queueText.value.trim()) {
    $('queue-edit-error').textContent = '请填写消息内容，或取消编辑后撤回消息。';
    return;
  }
  setQueueSaving(edit, true);
  $('queue-edit-error').textContent = '';
  try {
    await changeQueue(edit.sessionId, edit.item, { action: 'edit', text: queueText.value });
    queueEditor.close();
  } catch (error) {
    $('queue-edit-error').textContent = error.message;
  } finally {
    setQueueSaving(edit, false);
  }
};

function renderQueue(session, task) {
  const panel = $('message-queue');
  const queue = task && state.messageQueues?.[task.id];
  const items = queue?.items ?? [];
  panel.hidden = !items.length;
  const waiting = state.interactions.some((r) => r.sessionId === session.id);
  const canSwitch =
    !!queue?.runningId &&
    task?.state === 'running' &&
    session.status === 'running' &&
    !session.operation &&
    !waiting;
  const manageable =
    !['closed', 'detached'].includes(session.status) && task?.state !== 'cancelled';
  const signature = JSON.stringify([
    session.id,
    manageable,
    queue,
    canSwitch,
    waiting,
    updatingQueues.has(session.id),
  ]);
  if (queueSignature === signature) return;
  queueSignature = signature;
  const scroll = panel.dataset.sessionId === session.id ? panel.querySelector('ol')?.scrollTop : 0;
  panel.dataset.sessionId = session.id;
  panel.replaceChildren();
  if (!items.length) return;
  const busy = updatingQueues.has(session.id);
  const pending = items.some((i) => i.priority);
  const hasLaunch = items.some((i) => i.initial);
  const plan =
    queue.sendCount < items.length
      ? queue.sendCount === 1
        ? '，将合并发送'
        : '，将分 ' + queue.sendCount + ' 次发送'
      : '';
  const caption = node('strong', '', '排队中 · ' + items.length + ' 条消息' + plan);
  caption.setAttribute('role', 'status');
  const hint = node(
    'span',
    '',
    busy
      ? '正在更新队列…'
      : waiting
        ? '请先在卡片处理审批或提问'
        : pending
          ? '已指定下一条，等待调度'
          : canSwitch
            ? '当前轮结束后发送'
            : '等待任务可执行',
  );
  const head = node('div', 'queue-head');
  head.append(caption, hint);
  panel.append(head);
  if (manageable && items.some((item) => !Number.isInteger(item.revision)))
    panel.append(
      node('p', 'footnote', '当前后端不支持编辑和撤回。请在任务空闲时更新并重启 tab-ai 服务。'),
    );
  const list = node('ol', '');
  let movedRow;
  for (const [index, item] of items.entries()) {
    const row = node('li', '');
    if (item.id === movedMessage?.id && item.revision > movedMessage.revision) movedRow = row;
    const time = new Date(item.at);
    const stamp = node(
      'time',
      '',
      time.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }),
    );
    stamp.dateTime = time.toISOString();
    stamp.title = time.toLocaleString('zh-CN');
    const text = node('span', 'queue-text', item.text);
    row.append(
      node('span', '', item.initial ? '目标' : item.priority ? '优先' : String(index + 1)),
      stamp,
      text,
    );
    const actions = node('div', 'queue-actions');
    const addAction = (label, description, fn, disabled = false) => {
      const button = node('button', '', label);
      button.type = 'button';
      button.title = description;
      button.setAttribute('aria-label', description + '（第 ' + (index + 1) + ' 条）');
      button.disabled = busy || disabled;
      button.onclick = safe(fn);
      actions.append(button);
      return button;
    };
    if (manageable && Number.isInteger(item.revision) && !(item.priority && queue.runningId)) {
      if (!item.initial && items.length > (hasLaunch ? 2 : 1)) {
        for (const [direction, icon, offset] of [
          ['up', '↑', -1],
          ['down', '↓', 1],
        ]) {
          const neighbor = items[index + offset];
          addAction(
            icon,
            direction === 'up' ? '上移' : '下移',
            () =>
              changeQueue(session.id, item, { action: 'move', direction, neighborId: neighbor.id }),
            !neighbor || neighbor.initial || item.priority || neighbor.priority,
          );
        }
      }
      addAction('编辑', '编辑', () => openQueuedMessage(session.id, item));
      addAction('撤回', '撤回', async () => {
        const content = item.truncated
          ? (await queueRequest(session.id, item, { action: 'read' })).text
          : item.text;
        if (selected !== session.id) return;
        const note = item.initial
          ? '撤回后保留任务。如果还有排队消息，下一条会成为新目标，否则等待你重新输入。'
          : '从队列移除这条消息？当前轮和其他消息会保留。';
        if (await confirmAction('撤回消息', note + '\n\n' + content))
          await changeQueue(session.id, item, { action: 'cancel' });
      }).className = 'queue-cancel';
    }
    if (canSwitch && !pending && !busy && !hasLaunch) {
      const button = node('button', '', '中断并执行');
      button.type = 'button';
      button.title = '中断当前轮，单独执行这条消息，其他消息仍在队列中';
      button.onclick = safe(async () => {
        if (selected !== session.id || updatingQueues.has(session.id)) return;
        const confirmed = await confirmAction(
          '中断并执行',
          '中断当前执行并优先发送下面的消息？将沿用原会话，保留其他排队消息。已执行的操作不会回滚，远端命令可能仍在运行。\n\n' +
            item.text,
        );
        if (!confirmed) return;
        if (selected !== session.id || !button.isConnected)
          throw Error('当前轮次或队列已变化，请重新核对消息。');
        updatingQueues.add(session.id);
        button.disabled = true;
        try {
          await api('/sessions/' + session.id + '/interrupt-next', {
            runningId: queue.runningId,
            jobId: item.id,
            revision: item.revision,
          });
        } finally {
          updatingQueues.delete(session.id);
          queueSignature = '';
          await refresh();
        }
      });
      actions.append(button);
    }
    if (actions.childElementCount) row.append(actions);
    list.append(row);
  }
  panel.append(list);
  list.scrollTop = scroll || 0;
  if (movedRow) {
    movedRow.scrollIntoView({ block: 'nearest' });
    movedMessage = undefined;
  }
}
function renderState() {
  const session = state.sessions.find((s) => s.id === selected);
  renderApprovalPolicyFeedback(session);
  if (!session) return;
  $('title').textContent =
    `${session.title || { codex: 'Codex', claude: 'Claude Code', opencode: 'OpenCode', traecli: 'TRAE CLI', agy: 'Antigravity CLI', pi: 'Pi' }[session.agent]} / ${session.id.slice(0, 8)}`;
  $('subtitle').textContent = session.workspace;
  $('agent').textContent = {
    codex: 'CODEX',
    claude: 'CLAUDE CODE',
    opencode: 'OPENCODE',
    traecli: 'TRAE CLI',
    agy: 'ANTIGRAVITY CLI',
    pi: 'PI',
  }[session.agent];
  const task = state.tasks?.find((t) => t.sessionId === session.id);
  renderTurnWarning(session, selectedNode(session.id)?.presentation?.warning);
  renderQueue(session, task);
  const completed = completedTaskActions(session, task);
  const cancelled = task?.state === 'cancelled';
  $('status').hidden =
    cancelled || (!session.operation && !['interrupted', 'error'].includes(session.status));
  $('status').textContent = session.operation === 'compact' ? '压缩中' : labels[session.status];
  $('status').className = `status ${session.status}`;
  $('im-entry-status').hidden = !session.imEntry;
  $('im-entry-note').textContent = session.imEntry?.detail || '';
  const nativeId =
    session.agent === 'pi'
      ? (session.nativeId?.match(/_([^/\\]+)\.jsonl$/)?.[1] ?? session.nativeId)
      : session.nativeId;
  $('source').textContent =
    `${platformNames[session.route.platform]} · ${nativeId?.slice(0, 16) || '等待首次启动'}`;
  $('session-settings-summary').textContent = session.pendingSettings
    ? '已排队 · ' + session.pendingSettings.settings.model
    : session.settings
      ? `${session.settings.model} · ${session.settings.effort || '无可选思考档位'}`
      : '沿用原生会话 / 本机配置';
  $('instructions-text').textContent = session.instructions || '未设置，沿用原生指令。';
  const busy = !!session.operation || ['running', 'waiting'].includes(session.status);
  const recovery = taskRecoveryState(session, task);
  const automaticRecovery =
    task?.state === 'blocked' &&
    state.taskNodes?.some((n) => n.taskId === task.id && n.presentation?.state === 'active');
  $('task-recovery').hidden =
    session.status === 'closed' ||
    !recovery.needed ||
    automaticRecovery ||
    ['model', 'reconcile'].includes(recovery.action);
  $('task-recovery-text').textContent = recovery.text;
  $('task-resume').disabled = !recovery.canResume || taskRecoverySaving.has(session.id);
  $('task-resume').textContent = recovery.action === 'diagnose' ? '检查并继续' : '继续任务';
  $('task-diagnose').disabled = taskRecoverySaving.has(session.id);
  if (taskRecoverySaving.has(session.id)) $('task-resume').textContent = '处理中…';
  const needsEvidence = recovery.action === 'diagnose';
  $('task-recovery-label').hidden = $('task-recovery-evidence').hidden = !needsEvidence;
  $('task-recovery-evidence').required = needsEvidence;
  $('task-recovery-evidence').readOnly = taskRecoverySaving.has(session.id);
  if (!recoveryEvidenceDrafts.matches(session.id, task?.failure?.id)) {
    recoveryValidation();
    $('task-recovery-evidence').value = recoveryEvidenceDrafts.select(
      session.id,
      task?.failure?.id,
    );
  }
  const attempt = task?.recoveries?.at(-1);
  if (
    attempt &&
    (!taskRecoveryFeedback.has(session.id) || attempt.at >= taskRecoveryFeedback.get(session.id).at)
  ) {
    taskRecoveryFeedback.set(session.id, {
      text: {
        queued: '恢复请求已登记，等待执行。',
        running: '已恢复，原任务正在执行。',
        succeeded: '恢复轮次执行完成，可查看最新对话；任务成果仍按原验收流程处理。',
        failed: '恢复仍未完成：' + (task.failure?.message || attempt.message),
      }[attempt.state],
      at: attempt.at,
    });
  }
  const recoveryFeedback = taskRecoveryFeedback.get(session.id);
  const modelError =
    recoveryFeedback?.failureId === task?.failure?.id &&
    recoveryFeedback?.revision === (session.settingsRevision ?? 0) &&
    recoveryFeedback.error;
  $('task-recovery-status').hidden =
    session.status === 'closed' ||
    !recoveryFeedback ||
    (recovery.needed && recoveryFeedback.at < task.failure?.at) ||
    (recovery.action === 'model' && !modelError);
  $('task-recovery-status').dataset.error = String(!!recoveryFeedback?.error);
  $('task-recovery-status').textContent = recoveryFeedback?.text || '';
  $('initial-task').hidden = !session.pendingInitialTask || session.status === 'closed';
  $('initial-task-text').textContent = session.pendingInitialTask || '';
  $('begin-session').disabled = busy || session.status !== 'idle';
  $('compose-target').textContent =
    `发送给：${task?.title || sessionDisplayTitle(session)} · ${session.id.slice(0, 8)}`;
  $('reset-session').hidden = !state.dualEntryTasks;
  $('reset-session').disabled = cancelled || busy || session.status === 'detached';
  $('workspace-settings').disabled = busy || session.status === 'detached';
  $('agent-relay').hidden = cancelled || !state.agentRelay;
  $('agent-relay').onclick = () =>
    showAgentRelay(
      api,
      session.id,
      state.agentCatalog,
      (stage) => {
        if (stage?.state === 'active' && selected === session.id && !childDrafts.has(selected)) {
          select(session.id, task?.id, { tab: 'conversation' });
          $('prompt').focus();
        } else void refresh();
      },
      session.agent,
    );
  $('workspace-settings').title =
    '仅修改本节点；已存在的子任务保持原目录。Agent 不支持保留上下文时会明确提示。';
  $('compact-session').disabled =
    cancelled || busy || !session.nativeId || session.status === 'detached';
  $('session-loops').disabled = session.status === 'detached';
  $('stop').textContent = session.operation === 'compact' ? '停止压缩' : '停止当前轮';
  $('stop').disabled = !busy;
  $('native').disabled = cancelled || busy || !session.nativeId || session.status === 'closed';
  $('attach').hidden = session.status !== 'detached';
  $('open-session').hidden = cancelled || session.status !== 'closed';
  $('close-session').hidden = cancelled || session.status === 'closed';
  $('close-session').disabled = session.status === 'detached';
  const record = selectedNode(session.id);
  $('pause-task').hidden =
    !task ||
    record?.presentation?.state === 'paused' ||
    task.executionMode === 'interactive' ||
    ['paused', 'completed', 'cancelled', 'blocked'].includes(task.state) ||
    ['closed', 'detached'].includes(session.status);
  const steerRunId = state.steerableRuns?.[session.id];
  const compose = composerState(session, task, state.interactions, Date.now(), !!steerRunId);
  $('composer').dataset.recoveryAction = compose.recoveryAction || '';
  $('composer').dataset.steerRunId =
    (!compose.disabled && !compose.recoveryAction && steerRunId) || '';
  $('queue-send').hidden = !steerRunId || compose.disabled || !record?.capabilities?.canQueueInput;
  $('send').title = steerRunId ? '立即追加到当前轮，发送后无法撤回（Enter）' : '';
  updateSendLabel();
  $('send').disabled =
    sending.has(session.id) ||
    compose.disabled ||
    automaticRecovery ||
    taskRecoverySaving.has(session.id);
  $('queue-send').disabled = $('send').disabled;
  const relayHint =
    !compose.disabled &&
    !compose.recoveryAction &&
    !automaticRecovery &&
    !record?.presentation?.queuedJobs
      ? relayInputHint(
          session,
          state.agentStageStates?.[session.id],
          state.agentCatalog.find((a) => a.id === session.agent)?.name || session.agent,
        )
      : '';
  $('prompt').placeholder =
    compose.recoveryAction === 'check'
      ? '可补充已完成的步骤，留空由 Agent 先检查…'
      : compose.recoveryAction
        ? '可补充要求，留空则继续原任务…'
        : completed
          ? '输入问题或新的工作要求…'
          : '输入任务要求或后续指令…';
  renderChildComposer(session, task, record);
  if (!record?.presentation?.queuedJobs) queuedInputs.delete(session.id);
  const target =
    session.route.platform === 'local'
      ? ''
      : '结果将回传' + platformNames[session.route.platform] + '会话';
  const hint =
    steerRunId && !compose.disabled
      ? compose.hint
      : record?.presentation?.warning && !compose.disabled
        ? '进展未确认，发送后可在队列中选择“中断并执行”。'
        : queuedInputs.has(session.id) && !compose.disabled && $('message-queue').hidden
          ? '补充已排队，当前轮结束后处理。'
          : state.delegatedQuestions?.some((q) => q.sessionId === session.id) &&
              !state.interactions.some((r) => r.sessionId === session.id)
            ? '等待父任务回答，可在卡片上接管。'
            : automaticRecovery
              ? '正在自动恢复，请稍候。'
              : compose.hint;
  $('compose-hint').textContent =
    [relayHint, hint, target].filter(Boolean).join(' · ') || 'Enter 发送，Shift + Enter 换行';
}
const messageFormats = new Map();
async function openWorkspaceDocument(reference, caller, context = {}) {
  const params = new URLSearchParams({ path: reference.path });
  if (context.stageId) params.set('stageId', context.stageId);
  if (context.eventId) params.set('eventId', String(context.eventId));
  if (context.reportId) params.set('reportId', context.reportId);
  if (context.basePath) params.set('basePath', context.basePath);
  const doc = await api(`/sessions/${caller}/workspace-document?${params}`);
  if (selected !== caller) return;
  const rawParams = new URLSearchParams(params);
  showReportDocument(doc, {
    line: reference.line,
    onFileLink: (next) =>
      void safe(() =>
        openWorkspaceDocument(next, caller, {
          stageId: context.stageId,
          eventId: context.eventId,
          reportId: context.reportId,
          basePath: doc.path,
        }),
      )(),
    loadMedia: (signal) =>
      apiBlob(`/sessions/${caller}/workspace-document/raw?${rawParams}`, { signal }),
    onDownload: async (signal) => {
      const dl = new URLSearchParams(rawParams);
      dl.set('download', '1');
      const blob = await apiBlob(`/sessions/${caller}/workspace-document/raw?${dl}`, { signal });
      triggerBlobDownload(blob, doc.filename);
    },
  });
}
function transcriptMessage(kind, author, event, text) {
  const message = node('article', 'message ' + kind),
    content = node('div', 'message-content'),
    meta = node('div', 'meta'),
    at = new Date(event.at),
    timestamp = node('time', '', at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }));
  message.dataset.scrollKey = String(event.id);
  timestamp.dateTime = at.toISOString();
  timestamp.title = at.toLocaleString();
  meta.append(node('span', 'role', author), timestamp);
  const body = node('div', 'body');
  if (['user', 'assistant', 'response', 'topic_summary_input'].includes(kind)) {
    const key = `${selected}:${event.id}`,
      caller = selected;
    const toggle = node('button', 'message-format');
    toggle.type = 'button';
    const draw = () => {
      const raw = messageFormats.get(key) === 'raw';
      toggle.textContent = raw ? '格式化阅读' : '查看原文';
      toggle.setAttribute('aria-pressed', String(raw));
      if (raw) {
        body.classList.remove('markdown-body', 'markdown-fallback');
        body.textContent = text;
      } else
        renderMarkdown(body, text, {
          onFileLink: (reference) =>
            void safe(() =>
              openWorkspaceDocument(reference, caller, {
                stageId: event.stageId,
                eventId: event.id,
              }),
            )(),
        });
    };
    toggle.onclick = () => {
      const restore = preserveConversationScroll($('messages'));
      messageFormats.set(key, messageFormats.get(key) === 'raw' ? 'formatted' : 'raw');
      draw();
      restore();
    };
    meta.append(toggle);
    draw();
  } else body.textContent = text;
  content.append(meta, body);
  message.append(content);
  return message;
}
// Keep the raw input in the expanded record. Reserve the one-line preview for the command.
function toolPreview(tool) {
  const input = tool.input;
  let preview = input.slice(0, 320);
  if (tool.name === '执行命令') {
    preview = preview.replace(/\r?\n工作目录：[^\n]*$/, '');
    const shell = /^\/(?:usr\/)?bin\/(?:zsh|bash|sh) -lc (['"])([\s\S]+)\1$/.exec(preview);
    if (shell) preview = shell[2];
  }
  return preview.replace(/\s+/g, ' ').trim() + (input.length > 320 ? '…' : '');
}
const parsedEvents = new WeakMap();
function eventPayload(event) {
  if (!parsedEvents.has(event)) parsedEvents.set(event, JSON.parse(event.text));
  return parsedEvents.get(event);
}
function renderEvents(events, { prepend = false } = {}) {
  const container = $('messages');
  const restoreScroll = preserveConversationScroll(container, { prepend });
  const expanded = new Set(
    [...container.querySelectorAll('details[open]')].map((e) => e.dataset.key),
  );
  const groups = new Map(),
    inputs = new Map(),
    coveredUsers = new Set(),
    visible = [];
  for (const e of events)
    if (e.type === 'agent_input') {
      try {
        coveredUsers.add(eventPayload(e).userEventId);
      } catch {}
    }

  for (const event of events) {
    if (['user', 'topic_summary_input'].includes(event.type) && coveredUsers.has(event.id))
      continue;
    if (event.type === 'agent_input') {
      try {
        const input = eventPayload(event);
        if (inputs.has(input.runId))
          Object.assign(inputs.get(input.runId), { input, source: event });
        else {
          const row = { ...event, input, source: event };
          inputs.set(input.runId, row);
          visible.push(row);
        }
      } catch {}
    } else if (event.type === 'tool' || event.type === 'agent_tool') {
      try {
        const tool = eventPayload(event);
        if (!tool.runId || !tool.id) continue;
        if (!groups.has(tool.runId)) {
          const group = {
            type: 'tools',
            versions: [],
            id: tool.runId,
            stageId: event.stageId,
            tools: new Map(),
          };
          groups.set(tool.runId, group);
          visible.push(group);
        }
        groups.get(tool.runId).versions.push(event.id, event.at);
        const tools = groups.get(tool.runId).tools,
          prior = tools.get(tool.id);
        if (
          prior?.full &&
          event.type === 'tool' &&
          ['interrupted', 'unknown'].includes(tool.status)
        )
          prior.status = tool.status;
        else if (!prior?.full || event.type === 'agent_tool')
          tools.set(tool.id, { ...prior, ...tool, full: event.type === 'agent_tool' });
      } catch {}
    } else if (
      [
        'user',
        'assistant',
        'error',
        'delivery_error',
        'activity',
        'system',
        'decision',
        'topic_summary_input',
        'task_coordination',
        'task_report_read',
      ].includes(event.type)
    )
      visible.push(event);
  }
  const stages = state.agentStageStates?.[selected] || [];
  const agentName = (id) => state.agentCatalog?.find((a) => a.id === id)?.name || id;
  let precedingStage;
  const withBoundaries = visible.flatMap((event) => {
    const key = event.stageId || 'legacy';
    if (key === precedingStage) return [event];
    precedingStage = key;
    const stage = stages.find((s) => s.id === event.stageId);
    return [
      {
        type: 'stage-boundary',
        id: key,
        label: stage
          ? `阶段 ${stage.ordinal} · ${agentName(stage.agent)}`
          : event.stageId
            ? `执行阶段 · ${event.stageId.slice(0, 8)}`
            : '历史记录 · 未登记执行阶段',
      },
      event,
    ];
  });
  function renderItem(event) {
    if (event.type === 'stage-boundary') return node('div', 'stage-boundary', event.label);
    if (event.type === 'tools') {
      const names = {
        running: '等待工具结果',
        waiting: '待审批',
        waiting_answer: '待回答',
        blocked: '未执行',
        completed: '已完成',
        failed: '失败',
        interrupted: '已中断',
        unknown: '结果未上报',
      };
      const group = node('details', 'tool-run');
      group.dataset.key = event.id;
      group.dataset.scrollKey = 'tools:' + event.id;
      group.open = expanded.has(event.id);
      const tools = [...event.tools.values()];
      const heading = node('summary', 'tool-heading', '工具调用 · ' + tools.length + ' 次');
      for (const state of [
        'failed',
        'waiting',
        'waiting_answer',
        'running',
        'interrupted',
        'blocked',
        'unknown',
      ]) {
        const count = tools.filter((tool) => tool.status === state).length;
        if (!count) continue;
        const flag = node('span', 'tool-status', count + ' 项' + names[state]);
        flag.dataset.status = state;
        heading.append(flag);
      }
      group.append(heading);
      for (const tool of tools) {
        const item = node('details', 'tool-item');
        item.dataset.key = event.id + ':' + tool.id;
        item.open = expanded.has(item.dataset.key);
        const row = node('summary', 'tool-row');
        const status = node('span', 'tool-status', names[tool.status] || tool.status);
        status.dataset.status = tool.status;
        const name = node('button', 'tool-name tool-detail-open', tool.name);
        name.type = 'button';
        name.title = tool.name;
        name.setAttribute('aria-label', '查看完整工具详情：' + tool.name);
        const caller = selected,
          key = item.dataset.key;
        name.dataset.toolDetailKey = key + ':name';
        const openDetail = (event) => {
          event.preventDefault();
          event.stopPropagation();
          const focusKey = event.currentTarget.dataset.toolDetailKey;
          showToolDetail(tool, {
            isCurrent: () => selected === caller,
            returnFocus: () =>
              [...$('messages').querySelectorAll('[data-tool-detail-key]')].find(
                (element) => element.dataset.toolDetailKey === focusKey,
              ),
          });
        };
        name.onclick = openDetail;
        row.append(status, name);
        if (tool.input) row.append(node('span', 'tool-preview', toolPreview(tool)));
        if (tool.durationMs !== undefined) {
          const duration =
            tool.durationMs < 1000
              ? Math.round(tool.durationMs) + ' ms'
              : (tool.durationMs / 1000).toFixed(1) + ' 秒';
          row.append(node('span', 'tool-duration', duration));
        }
        const detail = node('div', 'tool-detail');
        const expand = node('button', 'tool-detail-read', '展开阅读');
        expand.type = 'button';
        expand.dataset.toolDetailKey = key + ':detail';
        expand.onclick = openDetail;
        detail.append(expand);
        if (tool.name?.length > 6 || (!tool.input && !tool.output && tool.exitCode === undefined))
          detail.append(node('div', '', tool.name));
        if (tool.input) detail.append(node('strong', '', '调用内容'), node('pre', '', tool.input));
        if (tool.output)
          detail.append(node('strong', '', '执行结果'), node('pre', '', tool.output));
        if (tool.exitCode !== undefined) detail.append(node('span', '', '退出码 ' + tool.exitCode));
        item.append(row, detail);
        group.append(item);
      }
      return group;
    }
    if (event.type === 'activity') return node('div', 'activity', `↳ ${event.text}`);
    if (event.type === 'task_report_read') {
      try {
        const r = JSON.parse(event.text);
        return node(
          'div',
          'activity',
          `报告全文已由框架提供 · ${r.reportId} · v${r.version} · 运行 ${r.runId}`,
        );
      } catch {
        return node('div', 'activity', '报告读取记录无法解析');
      }
    }
    if (event.type === 'agent_input') {
      const input = event.input;
      const task = state.tasks?.find((t) => t.sessionId === selected);
      const initial =
        task &&
        input.userText?.startsWith(
          '任务：' +
            task.title +
            '\n目标：' +
            task.objective +
            '\n验收条件：' +
            task.criteria +
            '\n',
        ) &&
        input.userText.includes('这是一个独立任务 session');
      const author =
        input.origin === 'task-coordination'
          ? '任务协调'
          : input.origin === 'child-report'
            ? '子任务报告'
            : initial
              ? '任务目标'
              : '用户';
      const explicit = '\n\n用户本次要求：\n';
      const extra = initial && input.userText.indexOf(explicit);
      const summary = initial
        ? task.objective + (extra >= 0 ? input.userText.slice(extra) : '')
        : input.userText;
      const message = transcriptMessage(
        input.origin === 'task-coordination' || input.origin === 'child-report' ? 'report' : 'user',
        author,
        event,
        summary,
      );
      const details = node('details', 'agent-input');
      details.dataset.key = `input:${input.runId}`;
      details.open = expanded.has(details.dataset.key);
      details.append(
        node(
          'summary',
          '',
          `${input.status === 'submitted' && input.receipt ? '原生 Agent 已受理' : input.status === 'submitted' ? '已记录提交，历史记录没有受理回执' : input.status === 'sending' ? '正在发送，尚未确认原生受理' : '输入已准备，尚未发送'} · 输入详情`,
        ),
        node(
          'p',
          'footnote',
          `${input.agent} · ${input.workspace} · ${input.nativeId || '原生会话待建立'}`,
        ),
        node('pre', '', input.text),
      );
      if (input.instructions)
        details.append(
          node(
            'strong',
            '',
            `本轮框架提供的附加指令（${input.instructionMode || '原生配置字段'}）`,
          ),
          node('pre', '', input.instructions),
        );
      for (const h of input.handoffs || []) {
        const report = node('details', 'task-settings');
        report.dataset.key = `handoff:${event.id}:${h.reportId}`;
        report.open = expanded.has(report.dataset.key);
        report.append(
          node(
            'summary',
            '',
            `关联交接资料：${h.sourceTitle} · ${h.sourceSessionId.slice(0, 8)} · v${h.version}`,
          ),
          node('p', '', h.summary),
        );
        const view = node('button', '', '查看交接文档 ↗'),
          caller = selected;
        view.onclick = safe(async () =>
          showReportDocument(await api(`/sessions/${caller}/reports/${h.reportId}/document`), {
            onFileLink: (next) =>
              void safe(() => openWorkspaceDocument(next, caller, { reportId: h.reportId }))(),
          }),
        );
        report.append(view);
        details.append(report);
      }
      message.append(details);
      return message;
    }
    if (event.type === 'decision') {
      try {
        const entry = JSON.parse(event.text);
        if (entry.source === 'parent') {
          const message = transcriptMessage('decision', '父任务已代答', event, '');
          const details = node('details', '');
          details.dataset.key = 'answer-' + entry.id;
          details.open = expanded.has(details.dataset.key);
          details.append(node('summary', '', entry.parentTitle + ' · 查看回答与依据'));
          for (const q of entry.questions)
            details.append(node('p', '', q.question + ' ' + entry.answer.answers[q.id].join('、')));
          details.append(node('p', '', '依据：' + entry.reason));
          message.querySelector('.body').append(details);
          return message;
        }
        if (entry.answer?.answers)
          return transcriptMessage(
            'decision',
            '用户回答',
            event,
            Object.values(entry.answer.answers).flat().join('、'),
          );
      } catch {}
    }
    // Resolve authors from this event's stage. The current agent may have taken over later.
    const agent = stages.find((s) => s.id === event.stageId)?.agent;
    const author =
      {
        user: '用户',
        assistant: state.agentCatalog?.find((a) => a.id === agent)?.name || agent || 'Agent',
        decision: '审批决定',
        topic_summary_input: '子任务报告',
        task_coordination: '任务进展',
        error: '执行异常',
        delivery_error: '投递异常',
      }[event.type] || '系统';
    return transcriptMessage(event.type, author, event, taskEventText(event));
  }
  const { keep, commit } = createTranscriptPatch(container);
  if (transcriptCursor)
    keep('older', transcriptCursor, () => {
      const more = node('button', '', '加载更早的对话');
      more.onclick = safe(async () => {
        const { signal } = transcriptController;
        more.disabled = true;
        try {
          const page = await transcriptPage(
            selected,
            new URLSearchParams({ before: String(transcriptCursor) }),
            signal,
          );
          if (signal.aborted) return;
          mergeTranscript(page.events);
          transcriptCursor = page.nextBefore;
          renderEvents(
            [...transcriptRows.values()].sort((a, b) => a.id - b.id),
            { prepend: true },
          );
        } finally {
          more.disabled = false;
        }
      });
      return more;
    });
  if (!daily)
    keep('coverage', true, () =>
      node(
        'p',
        'footnote',
        '展示框架实际提交的输入、公开回复和工具事件；原生未暴露的内部上下文不在此列，旧轮次可能缺少输入快照。',
      ),
    );
  const items =
    daily && stages.length === 1 && visible.every((e) => e.stageId === stages[0].id)
      ? visible
      : withBoundaries;
  const boundaries = new Map();
  for (const item of items) {
    let key = String(item.id),
      signature = item.source ?? item;
    if (item.type === 'tools') {
      key = 'tools:' + item.id;
      signature = item.versions.join(',');
    } else if (item.type === 'stage-boundary') {
      const count = boundaries.get(item.id) ?? 0;
      boundaries.set(item.id, count + 1);
      key = 'stage:' + item.id + (count ? ':' + count : '');
      signature = item.label;
    }
    keep(key, signature, () => renderItem(item));
  }
  if (!visible.length)
    keep('empty', true, () =>
      node('p', 'empty-messages', '会话已就绪。发送第一条消息，让 Agent 开始工作。'),
    );
  commit();
  restoreScroll();
}
if (!$('approval-reader')) {
  const dialog = node('dialog', 'approval-reader');
  dialog.id = 'approval-reader';
  dialog.setAttribute('aria-labelledby', 'approval-reader-title');
  const heading = node('div', 'approval-reader-heading');
  const title = node('strong', '', '工具调用审批');
  title.id = 'approval-reader-title';
  const close = node('button', '', '返回对话');
  close.id = 'approval-reader-close';
  close.type = 'button';
  heading.append(title, close);
  const status = node('p', 'approval-reader-status');
  status.id = 'approval-reader-status';
  status.setAttribute('role', 'status');
  const content = node('div', 'approval-reader-content');
  content.id = 'approval-reader-content';
  dialog.append(heading, status, content);
  document.body.append(dialog);
}
let approvalReaderRequest, approvalReaderReturn;
function closeApprovalReader() {
  if ($('approval-reader').open) $('approval-reader').close();
}
$('approval-reader-close').onclick = closeApprovalReader;
$('approval-reader').onclose = () => {
  approvalReaderRequest = undefined;
  $('approval-reader-content').replaceChildren();
  if (approvalReaderReturn?.isConnected) approvalReaderReturn.focus({ preventScroll: true });
};
function showApprovalReader(card, request, returnButton) {
  const dialog = $('approval-reader');
  const clone = card.cloneNode(true);
  const originalButtons = [...card.querySelectorAll('button')];
  [...clone.querySelectorAll('button')].forEach((button, index) => {
    button.onclick = originalButtons[index].onclick;
    button.disabled = originalButtons[index].disabled;
  });
  clone.querySelector('.approval-expand')?.remove();
  const detail = clone.querySelector('.approval-detail');
  if (detail) detail.open = true;
  clone.classList.add('approval-reader-card');
  approvalReaderRequest = request.id;
  approvalReaderReturn = returnButton;
  $('approval-reader-content').replaceChildren(clone);
  $('approval-reader-status').textContent = '';
  if (!dialog.open) dialog.showModal();
}

// Keep scoped approval inside the fullscreen document, even over the expanded reader.
// The original card is replaced when a request or its offered scope changes.
let scopeConfirmation;
function confirmApprovalScope(card, request, option, submit) {
  if (scopeConfirmation?.dialog.open || !card.isConnected) return;
  const dialog = node('dialog', 'approval-scope-confirm');
  let choice = option;
  const title = node('h2', '', option.label);
  title.id = 'approval-scope-title';
  const description = node(
    'p',
    '',
    option.description || '请确认允许当前请求及授权范围内的后续操作。',
  );
  description.id = 'approval-scope-description';
  dialog.setAttribute('aria-labelledby', title.id);
  dialog.setAttribute('aria-describedby', description.id);
  const actions = node('div', 'dialog-actions');
  const back = node('button', '', '返回');
  const confirm = node('button', 'primary', '确认允许');
  back.type = confirm.type = 'button';
  back.autofocus = true;
  back.onclick = () => dialog.close();
  confirm.onclick = () => {
    if (!dialog.open) return;
    dialog.close();
    if (!card.isConnected || (request.expiresAt != null && request.expiresAt <= Date.now())) {
      showError(new Error('审批请求已变化或过期，未提交授权。'));
      return;
    }
    submit(choice);
  };
  dialog.onclose = () => {
    if (scopeConfirmation?.dialog === dialog) scopeConfirmation = undefined;
    dialog.remove();
  };
  dialog.append(title, node('strong', '', request.approvalSummary?.operation || request.title));
  const session = request.approvalOffer?.sessionOption;
  if (option.id === 'class' && session?.id === 'session') {
    const label = node('label', 'choice');
    const checkbox = node('input');
    checkbox.type = 'checkbox';
    checkbox.onchange = () => {
      choice = checkbox.checked ? session : option;
      title.textContent = choice.label;
      description.textContent = choice.description;
      confirm.textContent = '确认' + choice.label;
    };
    label.append(checkbox, session.label);
    description.setAttribute('aria-live', 'polite');
    dialog.append(label);
  }
  if (option.id === 'directory') {
    const risk = request.approvalRisk;
    dialog.append(node('code', 'directory-scope', risk.scope.directory));
    confirm.textContent = risk.category === 'directory-edit' ? '确认本轮编辑' : '确认本轮读取';
    description.append(
      node(
        'span',
        'directory-limit',
        '该目录在工作区外。授权仅限当前会话，本轮匹配的待审批申请也会立即通过。',
      ),
    );
  }
  actions.append(back, confirm);
  dialog.append(description, actions);
  document.body.append(dialog);
  scopeConfirmation = { card, dialog };
  dialog.showModal();
}

async function chooseFutureTurns(card, request, origin) {
  if (scopeConfirmation?.dialog.open || !card.isConnected) return;
  const target = request.sessionId;
  const boundary = request.futureTurnChoice.boundary;
  const dialog = node('dialog', 'approval-scope-confirm future-turn-choice');
  const heading = node('h2', '', '本会话后续轮次审批');
  dialog.setAttribute('aria-label', heading.textContent);
  const status = node('p', 'footnote', '正在核验 Agent 支持的审批模式…');
  status.setAttribute('role', 'status');
  const select = node('select');
  select.setAttribute('aria-label', '后续审批方式');
  select.hidden = true;
  const actions = node('div', 'dialog-actions');
  const back = node('button', '', '返回');
  const save = node('button', 'primary', '保存');
  back.autofocus = true;
  back.onclick = () => dialog.close();
  save.disabled = true;
  actions.append(back, save);
  dialog.append(
    heading,
    node('strong', '', (origin?.title || target) + ' · ' + target.slice(0, 8)),
    node(
      'p',
      '',
      '从下一轮起生效，仅限这个会话。当前工具仍需单独决定。保留范围「' +
        permissionBoundaries[boundary][0] +
        '」。',
    ),
    select,
    status,
    actions,
  );
  dialog.onclose = () => {
    if (scopeConfirmation?.dialog === dialog) scopeConfirmation = undefined;
    dialog.remove();
  };
  document.body.append(dialog);
  scopeConfirmation = { card, dialog };
  dialog.showModal();
  try {
    const data = await api(`/sessions/${target}/approval-policy?refresh=execution`);
    if (!dialog.open || !card.isConnected) return;
    const presets = futureTurnPresets(data, boundary);
    if (!presets.length || data.pendingExecutionPolicy)
      throw Error('当前没有可用选项或已有排队设置，请查看任务权限。');

    select.replaceChildren(
      ...presets.map(
        (id) => new Option(permissionModes[id][0] + (id === 'native-auto' ? '（推荐）' : ''), id),
      ),
    );
    select.hidden = false;
    const current = data.frameworkMode === 'manual' ? 'ask' : 'risk';
    select.value = current;
    select.onchange = () => {
      const quiet = select.value === 'quiet';
      save.disabled = !select.value || select.value === current;
      save.textContent = quiet ? '确认后续轮次不再询问' : '保存';
      status.textContent =
        select.value === 'native-auto'
          ? permissionModes['native-auto'][1]
          : quiet
            ? '沙箱内的删除、脚本等高风险操作也可能直接执行。超出沙箱的操作可能失败。可随时在任务权限中改回。'
            : select.value === 'risk'
              ? '自动处理核验通过的普通读写，风险或范围不明的请求仍需确认。'
              : '原生上报的工具请求由你确认。';
    };
    select.onchange();
    save.onclick = async () => {
      if (!dialog.open || !card.isConnected || !presets.includes(select.value)) return;
      save.disabled = select.disabled = true;
      try {
        const saved = await api(`/sessions/${target}/approval-policy`, {
          revision: data.revision,
          futureTurns: { requestId: request.id, preset: select.value },
        });
        approvalPolicyFeedback.set(target, savedNotice(saved, {}));
        dialog.close();
        await refresh().catch(showError);
      } catch (error) {
        status.textContent = error.message;
        save.disabled = select.disabled = false;
      }
    };
  } catch (error) {
    status.textContent = error.message;
  }
}
const interactionCards = new WeakMap();
const submittingAnswers = new Set();
function interactionCard(request, drawer = false) {
  const card = node('div', 'interaction');
  interactionCards.set(card, JSON.stringify(request));
  card.dataset.requestId = request.id;
  if (request.parentSessionId) {
    const details = node('details', '');
    const child = state.tasks?.find((t) => t.sessionId === request.sessionId);
    const label =
      selected === request.parentSessionId
        ? '正在协调子任务 · ' + (child?.title || request.sessionId.slice(0, 8))
        : '等待父任务回答 · ' + request.parentTitle;
    details.append(node('summary', '', label));
    for (const q of request.questions)
      details.append(node('p', '', q.question + ' ' + q.options.join(' / ')));
    const takeover = node('button', '', '接管回答');
    takeover.type = 'button';
    takeover.onclick = safe(async () => {
      await api('/sessions/' + request.sessionId + '/takeover-question', { id: request.id });
      await refresh();
    });
    card.append(details, takeover);
    return card;
  }
  if (request.kind === 'approval') {
    card.classList.add('approval-card');
    const risk = request.approvalRisk;
    const level = risk?.level || 'unknown';
    const banner = node('div', 'approval-risk-banner risk-' + level);
    banner.append(
      node('strong', '', riskLabels[level]),
      node('span', '', risk?.reason || '请核对操作和参数。'),
    );
    card.append(banner);
    const summary = request.approvalSummary;
    const heading = node('div', 'approval-heading');
    const expand = node('button', 'approval-expand', '展开审批');
    expand.type = 'button';
    expand.onclick = () => showApprovalReader(card, request, expand);
    heading.append(
      node('h3', 'approval-operation', summary?.operation || request.title),
      ...(drawer ? [] : [expand]),
    );
    card.append(heading);
    if (summary?.preview?.text)
      card.append(node('pre', 'approval-command-preview', summary.preview.text));
  } else card.append(node('h3', '', request.title));
  const origin = state.sessions.find((s) => s.id === request.sessionId);
  if (!drawer)
    card.append(
      node(
        'p',
        request.kind === 'approval' ? 'approval-origin' : 'footnote',
        `来自：${origin?.title || request.sessionId} · ${request.sessionId.slice(0, 8)}`,
      ),
    );
  const decide = safe(async (answer) => {
    if (!card.isConnected || submittingAnswers.has(request.id)) return;
    submittingAnswers.add(request.id);
    card.querySelector('.answer-error')?.remove();
    const cards = [card, ...document.querySelectorAll('.interaction')].filter(
      (item) => item.dataset.requestId === request.id,
    );
    const buttons = [...new Set(cards.flatMap((item) => [...item.querySelectorAll('button')]))];
    if (approvalReaderRequest === request.id)
      $('approval-reader-status').textContent = '正在提交审批决定…';
    if (drawer && card.contains(document.activeElement)) card.focus({ preventScroll: true });
    buttons.forEach((b) => (b.disabled = true));
    try {
      await api(`/sessions/${request.sessionId}/answer`, { id: request.id, answer });
      $('error').hidden = true;
      await refresh();
      if (approvalReaderRequest === request.id) closeApprovalReader();
    } catch (error) {
      if (approvalReaderRequest === request.id)
        $('approval-reader-status').textContent = error.message;
      if (drawer) {
        const message = node('p', 'answer-error', error.message);
        message.setAttribute('role', 'alert');
        card.append(message);
      } else throw error;
    } finally {
      submittingAnswers.delete(request.id);
      buttons.forEach((b) => (b.disabled = false));
    }
  });
  if (request.elicitation) {
    if (request.kind === 'question') card.append(node('p', 'elicitation-detail', request.detail));
    if (request.elicitation.url) {
      try {
        const url = new URL(request.elicitation.url);
        if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) {
          const link = node('a', 'button-link', '打开授权页面 ↗');
          link.href = url.href;
          link.target = '_blank';
          link.rel = 'noopener noreferrer';
          card.append(link);
        }
      } catch {}
    }
  }
  if (request.kind === 'approval') {
    const summary = request.approvalSummary;
    if (summary) {
      const facts = node('dl', 'approval-facts');
      for (const fact of summary.facts) {
        if (
          summary.preview?.text &&
          ['命令预览', '变更行数', '文件概览'].includes(fact.label) &&
          fact.value === summary.preview.text
        )
          continue;
        facts.append(node('dt', '', fact.label), node('dd', '', fact.value));
      }
      if (facts.childElementCount) card.append(facts);
      if (summary.caution) card.append(node('p', 'approval-caution', summary.caution));
    }
    const options = supportedApprovalOptions(request);
    const rule = request.approvalRisk?.rule;
    const count = request.approvalRuleCount;
    const directory = ['path-boundary', 'workspace-boundary'].includes(rule);
    if (!drawer && (directory || count > 1)) {
      const hint = node('div', 'approval-repeat');
      hint.append(
        node(
          'strong',
          '',
          (request.approvalRisk?.scope?.directory ? '文件在工作目录外' : approvalReason(rule)) +
            (count ? ' · 同类申请第 ' + count + ' 次' : ''),
        ),
      );
      if (options.some((o) => o.id === 'directory')) {
        const risk = request.approvalRisk;
        hint.append(
          node('p', '', '工作目录为 ' + (origin?.workspace || '未上报') + '。本次目标在以下目录。'),
          node('code', 'directory-scope', risk.scope.directory),
          node(
            'p',
            '',
            risk.category === 'directory-edit'
              ? '如需连续编辑，可只授权本轮在此目录新建或修改直属普通文件。'
              : '如需连续读取，可只授权本轮读取此目录的直属普通文件。',
          ),
        );
      } else if (directory && origin)
        hint.append(
          node(
            'p',
            '',
            '当前工作目录为 ' +
              origin.workspace +
              '。若目标属于其他项目，可在本轮结束后切换目录。受保护路径仍需单独确认。',
          ),
        );
      else if (options.some((o) => o.id === 'class'))
        hint.append(
          node('p', '', '可选择「本轮允许此类」。符合授权范围的待审批和后续请求将自动通过。'),
        );
      const settings = node('button', '', count > 1 ? '太频繁？调整任务权限' : '查看任务权限');
      settings.type = 'button';
      settings.onclick = () => openApprovalPolicy(request.sessionId);
      hint.append(settings);
      card.append(hint);
    }
    const actions = node('div', 'answers');
    for (const option of options) {
      const style =
        option.id === 'allow'
          ? 'primary'
          : option.id === 'deny' && request.approvalRisk?.level === 'high'
            ? 'danger'
            : '';
      const b = node('button', style, option.label);
      b.type = 'button';
      b.dataset.approvalOption = option.id;
      b.title = option.description || '';
      const submit = ({ id }) =>
        decide(
          ['class', 'directory'].includes(id)
            ? { allow: true, scope: id, offerId: request.approvalOffer?.id }
            : id === 'session'
              ? { allow: true, scope: 'session' }
              : id === 'cancel'
                ? { allow: false, cancel: true }
                : { allow: id === 'allow' },
        );
      b.onclick = ['class', 'directory', 'session'].includes(option.id)
        ? () => confirmApprovalScope(card, request, option, submit)
        : () => submit(option);
      actions.append(b);
    }
    card.append(actions);
    if (!drawer && request.futureTurnChoice) {
      const choose = node('button', 'future-turn-policy', '设置本会话后续轮次审批');
      choose.type = 'button';
      choose.onclick = () => chooseFutureTurns(card, request, origin);
      card.append(choose);
    }
    const detail = node('details', 'approval-detail');
    detail.open =
      !drawer &&
      !summary?.preview?.text &&
      ['high', 'unknown'].includes(request.approvalRisk?.level);
    detail.append(
      node(
        'summary',
        '',
        !drawer && summary?.preview?.truncated ? '展开完整命令与参数' : '查看完整参数',
      ),
      node('pre', '', request.detail),
    );
    const policy = request.approvalContext ? ' · 策略：' + request.approvalContext.label : '';
    card.append(detail, node('p', 'approval-footer', '仅按所选范围生效 · 超时自动拒绝' + policy));
  } else {
    const inputs = new Map();
    if (request.detail) card.append(node('p', 'approval-caution', request.detail));
    for (const question of request.questions || []) {
      const group = node('fieldset', 'question');
      group.append(node('legend', '', question.question));
      const choices = [];
      let other;
      for (const [index, option] of (question.options || []).entries()) {
        const label = node('label', 'choice'),
          input = node('input');
        input.type = question.multiSelect ? 'checkbox' : 'radio';
        input.name = `${drawer ? 'inbox:' : ''}${request.id}:${question.id}`;
        input.value = option;
        input.onchange = () => {
          if (input.checked && other) other.value = '';
        };
        const detail = node('span', '', option);
        if (question.descriptions?.[index])
          detail.append(node('small', '', question.descriptions[index]));
        label.append(input, detail);
        group.append(label);
        choices.push(input);
      }
      if (!choices.length || question.allowOther !== false) {
        const label = node('label', '', choices.length ? '自定义回答（与选项二选一）' : '回答');
        other = node('input');
        other.placeholder = '输入回答';
        other.maxLength = 8000;
        other.oninput = () => {
          if (other.value) choices.forEach((c) => (c.checked = false));
        };
        label.append(other);
        group.append(label);
      }
      if (question.multiSelect) group.append(node('small', '', '可选择多项。'));
      inputs.set(question.id, () =>
        other?.value.trim() ? [other.value] : choices.filter((c) => c.checked).map((c) => c.value),
      );
      card.append(group);
    }
    const actions = node('div', 'answers');
    if (request.elicitation)
      for (const [action, label] of [
        ['decline', '拒绝本次请求'],
        ['cancel', '取消本次请求'],
      ]) {
        const b = node('button', '', label);
        b.onclick = () => decide({ answers: {}, action });
        actions.append(b);
      }
    const submit = node('button', 'primary', '提交全部回答');
    submit.onclick = () =>
      decide({
        answers: Object.fromEntries([...inputs].map(([id, values]) => [id, values()])),
      });
    actions.append(submit);
    card.append(actions);
  }
  return card;
}
function renderInteractions() {
  const delegated = (state.delegatedQuestions ?? []).filter(
    (q) => q.sessionId === selected || q.parentSessionId === selected,
  );
  const pending = [...consoleUI.pendingInteractions(), ...delegated],
    signature = JSON.stringify(pending);
  if (approvalReaderRequest && !pending.some((request) => request.id === approvalReaderRequest))
    closeApprovalReader();
  if (signature === interactionSignature) return;
  const restoreScroll = preserveConversationScroll($('messages'));
  interactionSignature = signature;
  // A second branch can request approval while the user is typing an answer.
  const existing = new Map(
    [...$('interactions').children].map((card) => [card.dataset.requestId, card]),
  );
  const focused = $('interactions').contains(document.activeElement)
    ? document.activeElement
    : null;
  $('interactions').replaceChildren(
    ...pending.map((request) => {
      const prior = existing.get(request.id);
      const key = JSON.stringify(request);
      if (prior && interactionCards.get(prior) === key) return prior;
      return interactionCard(request);
    }),
  );
  if (scopeConfirmation && !scopeConfirmation.card.isConnected) scopeConfirmation.dialog.close();
  if (focused?.isConnected) focused.focus({ preventScroll: true });
  if ($('approval-reader').open && approvalReaderRequest) {
    const request = pending.find((item) => item.id === approvalReaderRequest);
    const card = [...$('interactions').children].find(
      (item) => item.dataset.requestId === approvalReaderRequest,
    );
    if (request && card) {
      const position = $('approval-reader-content').scrollTop;
      const option = document.activeElement?.dataset?.approvalOption;
      showApprovalReader(card, request, card.querySelector('.approval-expand'));
      $('approval-reader-content').scrollTop = position;
      if (option)
        [...$('approval-reader-content').querySelectorAll('button')]
          .find((button) => button.dataset.approvalOption === option)
          ?.focus({ preventScroll: true });
    }
  }
  restoreScroll();
}

function createGlobalInbox() {
  const launch = $('global-inbox-launch');
  const drawer = $('global-inbox-drawer');
  const list = $('global-inbox-list');
  const empty = $('global-inbox-empty');
  const filters = $('global-inbox-filters');
  let filter = 'all',
    all = [],
    items = [],
    index = -1,
    previousFocus;
  const cards = new Map();
  const key = (item) => item.kind + ':' + item.id;
  const cardFor = (item) => cards.get(key(item)).card;

  function close() {
    drawer.hidden = true;
    launch.setAttribute('aria-expanded', 'false');
    (previousFocus?.isConnected ? previousFocus : launch).focus({ preventScroll: true });
  }

  function jump(item) {
    close();
    select(item.sessionId, item.taskId, {
      tab: item.kind === 'review' ? 'results' : 'conversation',
    });
    if (item.kind === 'review') $('root-review').scrollIntoView({ block: 'nearest' });
  }

  function buildCard(item) {
    const card = item.request
      ? interactionCard(item.request, true)
      : node('div', 'interaction review-card');
    card.classList.add('drawer-item');
    card.tabIndex = -1;
    card.setAttribute('role', 'listitem');
    const title = node('strong', 'inbox-task-title', item.title);
    const expiry = item.expiresAt
      ? new Date(item.expiresAt).toLocaleTimeString('zh-CN') + ' 到期'
      : '';
    const meta = node(
      'p',
      'inbox-meta',
      [item.agent, item.workspace, expiry].filter(Boolean).join(' · '),
    );
    const banner = card.querySelector('.approval-risk-banner');
    if (banner) banner.after(title, meta);
    else card.prepend(title, meta);
    const review = item.kind === 'review';
    if (review)
      card.append(
        node(
          'p',
          'inbox-result',
          item.task.result?.summary ||
            item.task.progress?.summary ||
            '任务已完成，请核对成果与验收条件。',
        ),
      );
    const go = node('button', 'inbox-jump', review ? '去验收' : '跳转到任务');
    go.type = 'button';
    go.onclick = () => jump(item);
    card.append(go);
    return card;
  }

  function highlight(next, focus = true) {
    index = next;
    for (const [i, item] of items.entries()) {
      const card = cardFor(item);
      card.classList.toggle('drawer-item-active', i === index);
      card.setAttribute('aria-current', String(i === index));
    }
    if (!focus) return;
    const active = index < 0 ? empty : cardFor(items[index]);
    active.focus({ preventScroll: true });
    if (index < 0) return;
    const box = active.getBoundingClientRect(),
      viewport = list.getBoundingClientRect();
    if (box.top < viewport.top || box.bottom > viewport.bottom) {
      list.scrollBy({
        top: box.top - viewport.top - 12,
        behavior: matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth',
      });
    }
  }

  function render(first = false) {
    const previous = items[index];
    const focused = document.activeElement;
    const hadFocus = list.contains(focused) || focused === empty;
    pruneCards();
    items = all.filter((item) => filter === 'all' || item.kind === filter);
    for (const button of filters.children)
      button.setAttribute('aria-pressed', String(button.dataset.kind === filter));
    empty.hidden = !!items.length;
    list.hidden = !items.length;
    // Keep the original forms through updates, reordering and filter changes.
    for (const [i, item] of all.entries()) {
      const id = key(item);
      const signature = JSON.stringify([
        item.title,
        item.agent,
        item.workspace,
        item.request ?? item.task,
      ]);
      if (cards.get(id)?.signature !== signature) {
        cards.get(id)?.card.remove();
        cards.set(id, { signature, card: buildCard(item) });
      }
      const card = cardFor(item);
      card.hidden = filter !== 'all' && item.kind !== filter;
      if (list.children[i] !== card) list.insertBefore(card, list.children[i] ?? null);
    }
    if (scopeConfirmation && !scopeConfirmation.card.isConnected) scopeConfirmation.dialog.close();
    const priorIndex = previous ? items.findIndex((item) => key(item) === key(previous)) : -1;
    const next = Math.min(
      items.length - 1,
      first ? 0 : priorIndex >= 0 ? priorIndex : Math.max(index, 0),
    );
    highlight(next, first || (hadFocus && (!focused.isConnected || focused === empty)));
    if (
      !first &&
      hadFocus &&
      focused.isConnected &&
      focused !== empty &&
      document.activeElement !== focused
    )
      focused.focus({ preventScroll: true });
  }

  function open() {
    if (drawer.hidden) previousFocus = document.activeElement;
    drawer.hidden = false;
    launch.setAttribute('aria-expanded', 'true');
    filter = 'all';
    list.scrollTop = 0;
    render(true);
  }
  launch.onclick = () => (drawer.hidden ? open() : close());
  $('global-inbox-close').onclick = close;
  filters.onclick = (event) => {
    if (!event.target.dataset.kind) return;
    filter = event.target.dataset.kind;
    list.scrollTop = 0;
    render(true);
  };
  function activate(event) {
    const card = event.target.closest('.drawer-item');
    if (card && card !== (items[index] && cardFor(items[index]))) {
      const next = items.findIndex((item) => cardFor(item) === card);
      if (next >= 0) highlight(next, false);
    }
  }
  list.addEventListener('focusin', activate);
  list.addEventListener('pointerdown', activate);
  const option = (item, id) => cardFor(item).querySelector(`[data-approval-option="${id}"]`);
  document.addEventListener(
    'keydown',
    (event) => {
      if (event.isComposing || document.querySelector('dialog[open]')) return;
      if (event.metaKey || event.ctrlKey) {
        if (event.key === '.') launch.click();
        else if (event.shiftKey && event.key.toLowerCase() === 'a') open();
        else return;
        event.preventDefault();
        return;
      }
      if (drawer.hidden || (!drawer.contains(event.target) && event.target !== document.body))
        return;
      if (
        handleDrawerKey(event, {
          items,
          currentIndex: index,
          select: highlight,
          close,
          jump,
          allow: (item) => option(item, 'allow')?.click(),
          deny: (item) => option(item, 'deny')?.click(),
          focusAllow: (item) => option(item, 'allow')?.focus(),
        })
      )
        event.stopPropagation();
    },
    true,
  );
  function pruneCards() {
    if (!cards.size) return;
    const live = new Set(all.map(key));
    for (const [id, { card }] of cards) {
      if (!live.has(id)) {
        card.remove();
        cards.delete(id);
      }
    }
  }
  return (snapshot) => {
    all = collectAttentionItems(snapshot);
    const count = $('global-inbox-count');
    count.textContent = all.length;
    count.hidden = !all.length;
    launch.setAttribute('aria-label', `待处理，${all.length} 项`);
    $('global-inbox-summary').textContent = `共 ${all.length} 项`;
    if (drawer.hidden) pruneCards();
    else render();
  };
}

let approvalPolicyTarget,
  approvalPolicyData,
  approvalPolicyContext = 0,
  permissionSnapshot,
  lastExplicitBoundary;
function renderApprovalPolicyFeedback(session) {
  const panel = $('approval-policy-feedback');
  if (!session) {
    panel.hidden = true;
    return;
  }
  let notice = approvalPolicyFeedback.get(session.id);
  if (!approvalPolicyFeedback.has(session.id) && session.pendingExecutionPolicy)
    notice = {
      text: '任务权限已保存并排队，下一轮生效，当前轮保持不变。',
      requestId: session.pendingExecutionPolicy.id,
      tone: 'info',
    };
  if (notice) {
    notice = updateApprovalPolicyNotice(notice, session);
    approvalPolicyFeedback.set(session.id, notice);
    $('approval-policy-feedback-text').textContent = notice.text;
    panel.className = `policy-feedback ${notice.tone}`;
  }
  panel.hidden = !notice;
}
function selectedPreset() {
  return $('approval-policy-form').querySelector('input[name="permission-mode"]:checked')?.value;
}
function permissionChoice(id, selectedId) {
  const [label, description] = permissionModes[id];
  const choice = node('label', 'permission-choice');
  const radio = node('input');
  radio.type = 'radio';
  radio.name = 'permission-mode';
  radio.value = id;
  radio.checked = selectedId === id;
  const body = node('span');
  const title = node('strong', '', label);
  if (id === 'native-auto') title.append(node('span', 'permission-recommended', '推荐'));
  body.append(title, node('small', '', description));
  choice.append(radio, body);
  return choice;
}
function renderPermissionBoundaries(boundary) {
  const preset = selectedPreset();
  const choices = allowedBoundaries(approvalPolicyData.executionCapabilities, preset);
  const select = $('execution-boundary');
  if (preset === 'inherit') boundary = 'inherit';
  else if (preset && preset !== 'legacy') lastExplicitBoundary = boundary;
  const valid = choices.includes(boundary);
  select.replaceChildren(...choices.map((id) => new Option(permissionBoundaries[id][0], id)));
  if (!valid && choices.length) {
    select.prepend(new Option('请选择可用范围', ''));
  }
  select.value = valid ? boundary : '';
  $('execution-boundary-label').hidden = !choices.length || preset === 'inherit';
}
function permissionSession() {
  return state.sessions.find((s) => s.id === approvalPolicyTarget);
}
function showApprovalPolicyDescription() {
  const data = approvalPolicyData;
  if (!data) return;
  const preset = selectedPreset();
  const boundary = $('execution-boundary').value;
  const legacy = preset === 'legacy';
  const recommendation = $('execution-preset').querySelector('.permission-recommended');
  if (recommendation)
    recommendation.hidden = !recommendNativeReview(
      data.executionCapabilities,
      boundary || (legacy ? 'inherit' : ''),
    );
  $('approval-advanced').hidden = !legacy;
  $('execution-description').hidden = $('execution-boundary-label').hidden;
  $('execution-description').textContent = permissionBoundaries[boundary]?.[1] || '';
  const framework = $('approval-framework-mode').value;
  $('approval-policy-description').textContent =
    data.frameworkModes.find((m) => m.id === framework)?.description || '';
  $('approval-native-settings').hidden = framework !== 'native';
  const custom = $('approval-native-source').value === 'session';
  $('approval-native-custom').hidden = !custom;
  $('approval-native-inherit').hidden = custom;
  const mode = $('approval-policy-mode').value;
  $('approval-native-description').textContent =
    data.nativeModes.find((m) => m.id === mode)?.description ||
    '请先读取原生选项，再选择当前 Agent 支持的模式。';
  const preview = permissionPreview(
    preset,
    boundary,
    data.automation?.paused,
    framework === 'native' && custom ? mode : '',
  );
  $('permission-preview').textContent =
    preview.text +
    (legacy &&
    data.executionPolicy &&
    data.executionPolicy.boundary !== 'inherit' &&
    !(framework === 'manual' && data.frameworkMode === 'risk-based')
      ? '原先指定的文件与终端权限会改用 Agent 默认值。'
      : '');
  $('permission-preview').classList.toggle('warning', preview.warning);
  $('permission-warning').hidden = !preview.warning;
  const probing = $('permission-advanced').hidden;
  $('permission-summary').hidden = probing || (!!boundary && preset !== 'inherit');
  $('permission-preview').hidden = probing;
  $('permission-summary').textContent =
    preset === 'inherit'
      ? '审批和执行范围均沿用 Agent 默认设置'
      : legacy
        ? '原有审批设置 · 可在旧版兼容设置中修改'
        : preset
          ? '所选范围 · ' + (permissionBoundaries[boundary]?.[0] || '请选择允许操作范围')
          : '当前设置已保留，请选择可用的审批方式。';
  const session = permissionSession();
  const active = ['running', 'waiting'].includes(session?.status);
  const clearAuto = legacy && framework === 'manual' && data.frameworkMode === 'risk-based';
  const blocked = !session || session.operation || ['detached', 'closed'].includes(session.status);
  const invalid = legacy
    ? (framework === 'native' && custom && !mode) || (active && !clearAuto)
    : !boundary;
  $('permission-timing').textContent = blocked
    ? '当前会话暂不能修改权限'
    : clearAuto
      ? '保存后停止自动批准'
      : active
        ? legacy
          ? '本轮结束后可修改原有设置'
          : '下轮生效，本轮不变'
        : '保存后供后续执行使用';
  const saved = data.pendingExecutionPolicy ?? data.executionPolicy;
  const unchanged = legacy
    ? !saved &&
      framework === data.frameworkMode &&
      (framework !== 'native' ||
        ($('approval-native-source').value === data.nativeSource &&
          (!custom || mode === data.mode)))
    : saved && saved.preset === preset && saved.boundary === boundary;
  $('approval-policy-save').disabled =
    !!unchanged ||
    !!blocked ||
    invalid ||
    !preset ||
    (preview.warning && !$('permission-ack').checked) ||
    $('execution-load').disabled;
  const switchButton = $('permission-switch');
  switchButton.disabled =
    !!blocked || active || session.id !== selected || $('workspace-settings').disabled;
  switchButton.textContent = active
    ? '本轮结束后可切换目录'
    : session?.id !== selected
      ? '请在来源会话中切换目录'
      : '切换工作目录';
}
function renderGrantControls(data) {
  const controls = $('approval-grants');
  const target = approvalPolicyTarget,
    context = approvalPolicyContext;
  const paused = data.automation?.paused;
  const update = (label, path) => {
    const b = node('button', '', label);
    b.type = 'button';
    b.onclick = async () => {
      b.disabled = true;
      try {
        const latest = await api('/sessions/' + target + '/' + path, {
          revision: data.revision,
          epoch: data.automation.epoch,
        });
        if (target !== approvalPolicyTarget || context !== approvalPolicyContext) return;
        approvalPolicyData = {
          ...latest,
          promptCounts: data.promptCounts,
          nativeReviewPromptCount: data.nativeReviewPromptCount,
        };
        renderGrantControls(approvalPolicyData);
        showApprovalPolicyDescription();
        $('approval-policy-error').textContent = '';
      } catch (e) {
        if (context === approvalPolicyContext) $('approval-policy-error').textContent = e.message;
      } finally {
        b.disabled = false;
      }
    };
    return b;
  };
  $('approval-policy-revoke').hidden = !data.grants.length && !data.canRevoke;
  controls.replaceChildren(
    node('strong', '', paused ? '自动批准已暂停' : '框架授权 · ' + data.grants.length),
    update(
      paused ? '恢复框架自动批准' : '暂停框架自动批准',
      'approval-automation/' + (paused ? 'resume' : 'pause'),
    ),
    node(
      'p',
      'footnote',
      '暂停会撤销本轮和本会话的框架授权。原生自行放行的操作不受影响。单独撤销授权不会关闭分级规则。' +
        (data.releasePending ? ' 原生许可等待本轮结束后清理。' : ''),
    ),
  );
  const directories = $('permission-directory-grants');
  directories.replaceChildren(node('h3', '', '本轮额外目录'));
  directories.hidden = true;
  for (const g of data.grants) {
    const row = node(
      'div',
      '',
      g.label +
        (g.persistence === 'session' ? ' · 本会话结束或 ' : ' · 本轮结束或 ') +
        new Date(g.expiresAt).toLocaleString() +
        ' 失效 · 来源 ' +
        g.requestId.slice(0, 8) +
        (g.lastUsed ? ' · 最近使用 ' + new Date(g.lastUsed).toLocaleTimeString() : ''),
    );
    row.append(update('撤销', 'approval-grants/' + g.id + '/revoke'));
    if (['directory-read', 'directory-edit'].includes(g.category)) {
      directories.hidden = false;
      directories.append(row);
    } else controls.append(row);
  }
}
function renderPermissionStatus(data) {
  const session = permissionSession();
  $('approval-policy-target').textContent =
    (session?.title || approvalPolicyTarget) + ' · ' + (session?.agent || '');
  $('permission-workspace').textContent = session?.workspace || '未提供工作目录';
  const framework = data.frameworkModes.find((m) => m.id === data.frameworkMode)?.label;
  $('execution-current').textContent =
    '已保存 · ' + permissionLabel(data.executionPolicy, framework);
  const result = data.executionPolicyQueueResult;
  $('permission-pending').textContent = data.pendingExecutionPolicy
    ? '下轮生效 · ' + permissionLabel(data.pendingExecutionPolicy)
    : result?.state === 'failed'
      ? result.message
      : '';
  $('permission-pending').hidden = !$('permission-pending').textContent;
  const live = data.nativeState;
  $('permission-actual').textContent =
    (live && live.verification !== 'launch-configured' ? 'Agent 已报告 · ' : '') +
    permissionReceipt(live);
  const review = $('permission-native-review');
  review.hidden = data.nativeReviewPromptCount === undefined;
  review.textContent = review.hidden
    ? ''
    : '自 ' +
      new Date(live.at).toLocaleString() +
      ' 确认由 Agent 审查以来，仍需你处理的申请有 ' +
      data.nativeReviewPromptCount +
      ' 次。';
  $('approval-native-effective').textContent = live
    ? `最近回执 · 审批 ${live.policy || '未上报'} · 审查者 ${live.reviewer || '未上报'} · 沙箱 ${live.sandbox || '未上报'} · 网络 ${live.networkAccess === undefined ? '未上报' : live.networkAccess ? '允许' : '受限'} · 附加写根 ${live.writableRootCount ?? '未上报'}。采样于 ${new Date(live.at).toLocaleString()}。${live.reused ? '沿用原实例回执。' : ''}`
    : '尚未收到当前配置的原生回执。';
  const history = $('permission-history');
  const counts = data.promptCounts || [];
  history.hidden = !counts.length;
  const totals = new Map();
  for (const { rule, count } of counts) {
    const label = approvalReason(rule);
    totals.set(label, (totals.get(label) || 0) + count);
  }
  history.replaceChildren(
    node(
      'h3',
      '',
      '本会话累计人工申请 · ' + counts.reduce((sum, item) => sum + item.count, 0) + ' 次',
    ),
  );
  for (const [label, n] of [...totals].sort((a, b) => b[1] - a[1])) {
    const row = node('div', 'permission-count', label);
    row.append(node('strong', '', n + ' 次'));
    history.append(row);
  }
  if (counts.some((item) => ['path-boundary', 'workspace-boundary'].includes(item.rule)))
    history.append(node('p', '', '若经常修改其他项目，请核对工作目录。受保护路径仍需单独确认。'));
}
function renderApprovalPolicyData(draft) {
  $('permission-advanced').hidden = false;
  const data = approvalPolicyData;
  if (data.automation) renderGrantControls(data);
  renderPermissionStatus(data);
  const caps = data.executionCapabilities;
  const policy = data.pendingExecutionPolicy ?? data.executionPolicy;
  const pi = permissionSession()?.agent === 'pi';
  const preset = draft?.preset ?? policy?.preset ?? (pi ? 'ask' : 'legacy');
  const common = ['native-auto', 'risk', 'ask', 'quiet'].filter(
    (id) => allowedBoundaries(caps, id).length,
  );
  const other = pi ? [] : ['legacy'];
  if (allowedBoundaries(caps, 'inherit').length) common.push('inherit');
  if (!common.length) common.push(...other.splice(0));
  $('execution-preset').replaceChildren(...common.map((id) => permissionChoice(id, preset)));
  $('permission-other').replaceChildren(...other.map((id) => permissionChoice(id, preset)));
  if (!selectedPreset() || !caps) $('permission-advanced').open = true;
  renderPermissionBoundaries(draft?.boundary ?? policy?.boundary ?? 'inherit');
  $('execution-capabilities').textContent = caps
    ? `能力来源 · ${caps.source}。${caps.detail}`
    : '未能核验 Agent 能力，原有设置保持不变。';
  $('approval-policy-coverage').textContent =
    data.coverage + (data.legacyAuto ? ' 旧版全部自动允许已停止自动放行。' : '');
  $('approval-framework-mode').replaceChildren(
    ...data.frameworkModes.map((m) => new Option(m.label, m.id)),
  );
  $('approval-framework-mode').value = draft?.framework ?? data.frameworkMode;
  $('approval-native-source').value = draft?.source ?? data.nativeSource;
  $('approval-policy-mode').replaceChildren(
    ...data.nativeModes.filter((m) => m.id !== 'native').map((m) => new Option(m.label, m.id)),
  );
  $('approval-policy-mode').value = draft?.mode || data.mode;
  $('permission-ack').checked = false;
  showApprovalPolicyDescription();
}
$('approval-policy-form').onchange = ({ target }) => {
  if (target.name === 'permission-mode') {
    const policy = approvalPolicyData.pendingExecutionPolicy ?? approvalPolicyData.executionPolicy;
    renderPermissionBoundaries(lastExplicitBoundary ?? policy?.boundary ?? 'inherit');
    if (target.value === 'legacy') $('permission-advanced').open = true;
  }
  if (target.id === 'execution-boundary') lastExplicitBoundary = target.value;
  if (target.id === 'approval-framework-mode' && target.value === 'native')
    $('approval-native-source').value = 'inherit';
  if (target.id !== 'permission-ack') $('permission-ack').checked = false;
  showApprovalPolicyDescription();
};
async function detectPermissions(native = false) {
  const context = approvalPolicyContext;
  const path = '/sessions/' + approvalPolicyTarget + '/approval-policy';
  $('approval-policy-error').textContent = '';
  $('execution-load').disabled = $('approval-native-load').disabled = true;
  $('execution-capabilities').textContent = '正在检测 Agent 能力…';
  showApprovalPolicyDescription();
  try {
    let next = await api(path + (native ? '?refresh=1' : '?refresh=execution'));
    if (context !== approvalPolicyContext) return;
    if (!native && !next.executionCapabilities) next = await api(path + '?refresh=1');
    if (context !== approvalPolicyContext) return;
    const draft = {
      preset: selectedPreset(),
      boundary: $('execution-boundary').value || undefined,
      framework: $('approval-framework-mode').value,
      source: $('approval-native-source').value,
      mode: $('approval-policy-mode').value,
    };
    const previous = approvalPolicyData;
    approvalPolicyData = next;
    renderApprovalPolicyData(
      previous.revision === next.revision && previous.executionCapabilities ? draft : undefined,
    );
  } catch (error) {
    if (context !== approvalPolicyContext) return;
    if (!native) {
      approvalPolicyData = { ...approvalPolicyData, executionCapabilities: undefined };
      renderApprovalPolicyData();
    }
    $('execution-capabilities').textContent = native
      ? '读取原生选项失败，原有设置保持不变。'
      : '检测失败，原有设置保持不变。';
    $('approval-policy-error').textContent = error.message;
    $('permission-advanced').open = true;
  } finally {
    if (context === approvalPolicyContext) {
      $('execution-load').disabled = $('approval-native-load').disabled = false;
      showApprovalPolicyDescription();
    }
  }
}
const openApprovalPolicy = safe(async (target = selected) => {
  const context = ++approvalPolicyContext;
  const parent = selected;
  const data = await api('/sessions/' + target + '/approval-policy');
  if (context !== approvalPolicyContext || parent !== selected) return;
  approvalPolicyTarget = target;
  permissionSnapshot = permissionState();
  lastExplicitBoundary = undefined;
  approvalPolicyData = data;
  const dialog = $('approval-policy-dialog');
  dialog.querySelectorAll('button,input,select').forEach((control) => (control.disabled = false));
  $('permission-advanced').open = false;
  $('approval-policy-error').textContent = '';
  if (data.executionCapabilities) renderApprovalPolicyData();
  else {
    renderPermissionStatus(data);
    $('execution-preset').replaceChildren(node('p', '', '正在检测 Agent 支持的权限…'));
    $('permission-other').replaceChildren();
    $('permission-advanced').hidden = true;
    $('execution-boundary').replaceChildren();
    $('execution-boundary-label').hidden = true;
    if (data.automation) renderGrantControls(data);
  }
  dialog.showModal();
  dialog.scrollTop = 0;
  if (!data.executionCapabilities) await detectPermissions();
});
// A native close event can arrive after the user has reopened the panel.
function closeApprovalPolicy() {
  approvalPolicyContext++;
  approvalPolicyTarget = approvalPolicyData = undefined;
  $('approval-policy-dialog').close();
}
$('approval-policy-dialog').oncancel = closeApprovalPolicy;
$('execution-load').onclick = () => detectPermissions();
$('approval-native-load').onclick = () => detectPermissions(true);
$('permission-switch').onclick = () => {
  if (selected !== approvalPolicyTarget || $('workspace-settings').disabled) return;
  closeApprovalPolicy();
  $('workspace-settings').click();
};
$('approval-policy-open').onclick = () => openApprovalPolicy();
$('approval-policy-quick').onclick = () => openApprovalPolicy();
$('approval-policy-cancel').onclick = closeApprovalPolicy;
$('approval-policy-feedback-open').onclick = () => openApprovalPolicy();
$('approval-policy-feedback-close').onclick = () => {
  approvalPolicyFeedback.set(selected, null);
  renderApprovalPolicyFeedback(state.sessions.find((s) => s.id === selected));
};
async function saveApprovalPolicy(revoke = false) {
  const target = approvalPolicyTarget,
    data = approvalPolicyData;
  if (!target || !data || (!revoke && $('approval-policy-save').disabled)) return;
  const controls = [
    ...$('approval-policy-dialog').querySelectorAll('button, input, select, textarea'),
  ];
  const disabled = controls.map((control) => control.disabled);
  return createApprovalPolicySaver({
    api,
    refresh,
    view: {
      isCurrent: (id, context) => id === approvalPolicyTarget && context === approvalPolicyContext,
      setBusy: (busy) =>
        controls.forEach((control, i) => {
          control.disabled = busy || disabled[i];
        }),
      close: closeApprovalPolicy,
      showError: (text) => {
        $('approval-policy-error').textContent = text;
      },
      showFeedback: (id, notice) => {
        approvalPolicyFeedback.set(id, notice);
        renderApprovalPolicyFeedback(state.sessions.find((s) => s.id === selected));
      },
    },
  })({
    target,
    data,
    context: approvalPolicyContext,
    revoke,
    preset: selectedPreset(),
    boundary: $('execution-boundary').value,
    frameworkMode: $('approval-framework-mode').value,
    nativeSource: $('approval-native-source').value,
    nativeMode: $('approval-policy-mode').value,
  });
}
$('approval-policy-form').onsubmit = (e) => {
  e.preventDefault();
  void saveApprovalPolicy();
};
$('approval-policy-revoke').onclick = () => void saveApprovalPolicy(true);
const executionRecordsUI = createExecutionRecords({ api, showError });
const agentPlansUI = createAgentPlans({ api });
const tokenUsageUI = createTokenUsage({ api });
function refreshUsage() {
  const panel = $('token-usage-panel');
  if (panel?.open && !panel.hidden) tokenUsageUI.refresh(selected);
}
$('token-usage-panel')?.addEventListener('toggle', refreshUsage);
// Observe only permission-related changes, leaving unsaved choices alone during normal polling.
function permissionState() {
  const session = permissionSession();
  return JSON.stringify([
    session?.agent,
    session?.currentStageId,
    session?.workspace,
    session?.status,
    session?.approvalControl,
    session?.nativeApprovalState?.at,
    session?.pendingExecutionPolicy?.id,
    session?.executionPolicyQueueResult?.state,
    state.interactions
      .filter((r) => r.sessionId === approvalPolicyTarget && r.kind === 'approval')
      .map((r) => r.id),
  ]);
}
async function refreshQueuedApprovalPolicy() {
  const target = approvalPolicyTarget;
  const before = approvalPolicyData;
  if (!before || !target || !$('approval-policy-dialog').open || $('execution-load').disabled)
    return;
  const snapshot = permissionState();
  const session = permissionSession();
  if (
    snapshot === permissionSnapshot &&
    session?.pendingExecutionPolicy?.id === before.pendingExecutionRequestId &&
    session?.executionPolicyQueueResult?.id === before.executionPolicyQueueResult?.id
  )
    return;
  const next = await api('/sessions/' + target + '/approval-policy').catch(() => undefined);
  if (
    !next ||
    before !== approvalPolicyData ||
    !$('approval-policy-dialog').open ||
    $('execution-load').disabled
  )
    return;
  permissionSnapshot = snapshot;
  approvalPolicyData = next;
  if (
    before.pendingExecutionRequestId !== next.pendingExecutionRequestId ||
    JSON.stringify(before.executionPolicy) !== JSON.stringify(next.executionPolicy) ||
    before.frameworkMode !== next.frameworkMode ||
    before.mode !== next.mode ||
    !next.executionCapabilities
  ) {
    lastExplicitBoundary = undefined;
    renderApprovalPolicyData();
    if (!next.executionCapabilities) void detectPermissions();
  } else {
    renderPermissionStatus(next);
    if (next.automation) renderGrantControls(next);
    showApprovalPolicyDescription();
  }
}
async function refresh(mode = 'full') {
  if (!token) return;
  if (polling) {
    refreshQueued = true;
    return;
  }
  polling = true;
  try {
    const currentToken = token;
    const next = await api('/state');
    if (currentToken !== token) return;
    // api() returns the same cached object for a 304.
    const stateChanged = next !== state;
    state = next;
    syncConnection(stateChanged ? state.channels : undefined);
    if (!stateChanged && mode === 'safety' && !pollingError) return;
    if (stateChanged) {
      drafts.prune(state.sessions.filter((s) => s.status !== 'closed').map((s) => s.id));
      updateGlobalInbox(state);
      setSelected(consoleUI.sync(state));
      const restoreScroll = preserveConversationScroll($('messages'));
      try {
        renderState();
        renderInteractions();
        consoleUI.render(state);
      } finally {
        restoreScroll();
      }
      await refreshQueuedApprovalPolicy();
    }
    refreshUsage();
    if (!$('agent-plans-panel').hidden) agentPlansUI.refresh(selected);
    else agentPlansUI.hide();
    const recordsVisible = !$('records-panel').hidden;
    if (recordsVisible && state.executionRecords) executionRecordsUI.refresh(selected);
    else {
      executionRecordsUI.hide();
      if (recordsVisible)
        $('records-note').textContent = '记录服务正在等待空闲更新；当前审批仍可在上方处理。';
    }
    if ((mode !== 'state' || !transcriptLoaded) && selected && !$('workspace').hidden) {
      const id = selected;
      const stages = (state.agentStageStates?.[id] || []).filter(
          (s) => s.state === 'active' || s.state === 'ended',
        ),
        signature = JSON.stringify(stages.map((s) => [s.id, s.ordinal, s.agent]));
      if (signature !== transcriptStageOptions) {
        transcriptStageOptions = signature;
        const all = node('option', '', '全部执行阶段');
        all.value = '';
        const nameOf = (agent) => state.agentCatalog?.find((a) => a.id === agent)?.name || agent;
        $('transcript-stage').replaceChildren(
          all,
          ...stages.map((s) => {
            const option = node('option', '', `阶段 ${s.ordinal} · ${nameOf(s.agent)}`);
            option.value = s.id;
            return option;
          }),
        );
        $('transcript-stage').value = transcriptStage;
      }
      await refreshTranscript(id);
    }
    if (pollingError && shownError === pollingError) {
      $('error').hidden = true;
      shownError = undefined;
    }
    pollingError = undefined;
  } catch (error) {
    $('connection-dot').className = error.network ? 'off' : 'pending';
    $('connection-label').textContent = error.network
      ? '服务器断开，正在重连'
      : $('auth-dialog').open
        ? '等待服务器认证'
        : '服务器数据同步异常';
    pollingError = error.network
      ? new Error('暂时无法连接服务，正在自动重连。已显示的内容和未发送的输入会保留。')
      : error;
    showError(pollingError);
  } finally {
    polling = false;
    if (refreshQueued) {
      refreshQueued = false;
      void refresh();
    }
  }
}
$('auth-form').onsubmit = (event) => {
  event.preventDefault();
  consoleUI.clearPendingReviews();
  disconnect();
  stateCache = undefined;
  token = $('token-input').value.trim();
  sessionStorage.setItem('tab-ai-token', token);
  $('auth-dialog').close();
  $('error').hidden = true;
  reconnect();
};
$('composer').onsubmit = (event) => {
  event.preventDefault();
  if (childDrafts.has(selected)) {
    $('child-parallel').click();
    return;
  }
  if ($('composer').dataset.configLocked === 'true' || $('send').disabled) return;
  const task = state?.tasks.find((t) => t.sessionId === selected);
  const recoveryAction = $('composer').dataset.recoveryAction;
  const steerRunId =
    event.submitter === $('queue-send') ? undefined : $('composer').dataset.steerRunId || undefined;
  if (recoveryAction === 'choose') {
    const picker = daily ? document.querySelector('[data-setting="model"]') : $('session-settings');
    picker.focus();
    picker.click();
    return;
  }
  void safe(async () => {
    const id = selected,
      draft = $('prompt').value,
      text = draft,
      inputVersion = selectedNode(id)?.inputVersion;
    if (!id || (!draft.trim() && !recoveryAction) || sending.has(id) || $('send').disabled) return;
    const session = state.sessions.find((s) => s.id === id);
    const target =
      recoveryAction === 'check'
        ? reconciliationTarget(session, task, draft)
        : recoveryAction === 'continue'
          ? recoveryTarget(session, task)
          : undefined;
    if (target?.error) throw Error(target.error);
    if (target && draft.length > 16000) throw Error('补充要求不能超过 16000 字，请精简后再继续。');
    if (inputVersion && draftVersions.get(id) && draftVersions.get(id) !== inputVersion) {
      const confirmed = await confirmAction(
        '发送消息',
        '编辑草稿时任务或交付版本已变化。确认将消息发送给当前版本？如已交付，发送将重新打开任务。',
      );
      if (!confirmed) return;
      if (
        selected !== id ||
        $('composer').dataset.recoveryAction !== recoveryAction ||
        selectedNode(id)?.inputVersion !== inputVersion ||
        $('prompt').value !== draft ||
        $('composer').dataset.configLocked === 'true' ||
        sending.has(id) ||
        $('send').disabled
      )
        throw Error('任务或草稿已变化，消息未发送。请重新核对后发送。');
      draftVersions.set(id, inputVersion);
    }
    sending.add(id);
    renderState();
    try {
      if (target) {
        try {
          await submitRecovery(
            id,
            task,
            target,
            recoveryAction === 'check' ? 'reconcile' : 'retry',
            target.text ?? (draft.trim() ? draft : undefined),
          );
        } catch (error) {
          taskRecoveryFeedback.set(id, {
            failureId: target.failure.id,
            revision: target.expectedRevision,
            text: error.message,
            error: true,
            at: Date.now(),
          });
          return;
        }
      } else {
        const previous = unconfirmedInputs.get(id);
        if (previous?.text === text && previous.unconfirmed) {
          if (
            !(await confirmAction(
              '再次发送',
              '上次追加未确认送达。请先核对原生会话，确认仍要再次发送这条消息？',
            ))
          )
            return;
          if (
            selected !== id ||
            $('prompt').value !== draft ||
            selectedNode(id)?.inputVersion !== inputVersion
          )
            throw Error('任务或草稿已变化，消息未发送。');
        }
        const key =
          previous?.text === text && !previous.unconfirmed ? previous.key : taskCreationKey();
        unconfirmedInputs.set(id, { text, key });
        const response = await api(`/sessions/${id}/messages`, {
          text,
          key,
          inputVersion,
          steerRunId,
        }).catch((error) => {
          if (error.unconfirmedSteer) unconfirmedInputs.set(id, { text, key, unconfirmed: true });
          throw error;
        });
        if (response?.queued) queuedInputs.add(id);
        unconfirmedInputs.delete(id);
        if (task?.state === 'blocked')
          taskRecoveryFeedback.set(id, {
            text: '补充说明已保存到故障诊断；修正执行条件后会带入原任务。',
            at: Date.now(),
          });
      }
      clearSubmittedDraft(id, draft);
      $('error').hidden = true;
      await refresh();
    } finally {
      sending.delete(id);
      if (state) {
        renderState();
        consoleUI.render(state);
        refreshUsage();
      }
    }
  })();
};
$('stop').onclick = safe(async () => {
  await api(`/sessions/${selected}/stop`, {});
  await refresh();
});
async function submitRecovery(id, task, diagnosis, action, text) {
  const signature = JSON.stringify([
    diagnosis.failure?.id,
    diagnosis.failure?.attempts,
    diagnosis.expectedStageId,
    diagnosis.expectedRevision,
    action,
    text,
  ]);
  let request = taskRecoveryRequests.get(id);
  if (request?.signature !== signature) {
    request = { signature, key: taskCreationKey() };
    taskRecoveryRequests.set(id, request);
  }
  const result = await api(`/tasks/${task.id}/recover`, {
    failureId: diagnosis.failure.id,
    expectedStageId: diagnosis.expectedStageId,
    expectedRevision: diagnosis.expectedRevision,
    key: request.key,
    action,
    ...(text ? { text } : {}),
  });
  taskRecoveryFeedback.set(id, { text: result.recovery.message, at: result.recovery.at });
}
$('task-diagnose').onclick = safe(async () => {
  const id = selected,
    task = state.tasks.find((t) => t.sessionId === id);
  if (!task || taskRecoverySaving.has(id)) return;
  taskRecoverySaving.add(id);
  taskRecoveryFeedback.set(id, { text: '正在读取诊断信息…', at: Date.now() });
  renderState();
  try {
    const diagnosis = await api(`/tasks/${task.id}/diagnose`);
    taskRecoveryFeedback.set(id, {
      text: [
        diagnosis.failure?.message,
        diagnosis.effective?.source ? '配置来源：' + diagnosis.effective.source : '',
        diagnosis.catalogError,
      ]
        .filter(Boolean)
        .join('；'),
      at: Date.now(),
    });
  } catch (error) {
    taskRecoveryFeedback.set(id, { text: error.message, error: true, at: Date.now() });
  } finally {
    taskRecoverySaving.delete(id);
    if (selected === id) renderState();
  }
});
$('task-resume').onclick = safe(async () => {
  const id = selected,
    task = state.tasks.find((t) => t.sessionId === id),
    session = state.sessions.find((s) => s.id === id);
  const view = taskRecoveryState(session, task);
  if (!view.canResume || ['model', 'reconcile'].includes(view.action) || taskRecoverySaving.has(id))
    return;
  const evidence = $('task-recovery-evidence').value;
  if (view.action === 'diagnose' && !evidence.trim()) {
    recoveryValidation('请先填写已完成的登录或授权配置变更。');
    return;
  }
  recoveryValidation();
  taskRecoverySaving.add(id);
  taskRecoveryFeedback.set(id, {
    text: view.action === 'diagnose' ? '正在检查执行配置…' : '正在提交恢复请求…',
    at: Date.now(),
  });
  renderState();
  try {
    if (view.action === 'resume') {
      await api(`/tasks/${task.id}/resume`, {});
      taskRecoveryFeedback.set(id, {
        text: '继续请求已登记，等待原任务执行结果。',
        at: Date.now(),
      });
    } else {
      const diagnosis = await api(`/tasks/${task.id}/diagnose`);
      if (selected !== id) {
        taskRecoveryFeedback.set(id, { text: '已切换会话，未提交恢复请求。', at: Date.now() });
        return;
      }
      if (
        task.failure?.id !== diagnosis.failure?.id ||
        session.currentStageId !== diagnosis.expectedStageId ||
        (session.settingsRevision ?? 0) !== diagnosis.expectedRevision
      )
        throw Error('任务状态或配置已变化，请刷新并重新核对。');
      if (view.action === 'diagnose' && (diagnosis.catalogError || !diagnosis.models.length)) {
        taskRecoveryFeedback.set(id, {
          text: [
            diagnosis.failure?.message,
            diagnosis.catalogError,
            '请先完成登录或授权配置，在此填写已处理说明，再检查并继续。',
          ]
            .filter(Boolean)
            .join('；'),
          at: Date.now(),
        });
        return;
      }
      const action = view.action === 'diagnose' ? 'reconcile' : 'retry';
      if (action === 'reconcile' && !recoveryEvidenceDrafts.matches(id, diagnosis.failure.id))
        throw Error('失败记录已变化，请重新核对当前子任务的执行结果。');
      const text = action === 'reconcile' ? evidence.trim() : undefined;
      await submitRecovery(id, task, diagnosis, action, text);
    }
    await refresh();
  } catch (error) {
    taskRecoveryFeedback.set(id, { text: error.message, error: true, at: Date.now() });
  } finally {
    taskRecoverySaving.delete(id);
    if (state) renderState();
  }
});
$('begin-session').onclick = safe(async () => {
  const id = selected;
  await api(`/sessions/${id}/begin`, {});
  await refresh();
});
$('pause-task').onclick = safe(async () => {
  const task = state.tasks?.find((t) => t.sessionId === selected);
  if (!task || task.executionMode === 'interactive') return;
  await api('/tasks/' + task.id + '/pause', {});
  await refresh();
});
$('close-session').onclick = safe(async () => {
  await api(`/sessions/${selected}/close`, {});
  await refresh();
});
$('open-session').onclick = safe(async () => {
  await api(`/sessions/${selected}/open`, {});
  await refresh();
});
$('native').onclick = safe(async () => {
  await api(`/sessions/${selected}/detach`, {});
  $('native-info').textContent =
    `在本机终端执行：\ntab-ai native ${selected}\n\n退出后自动交回。手动启动原生 CLI 时，退出后点击“已退出终端，交回”。`;
  $('native-info').hidden = false;
  await refresh();
});
$('attach').onclick = safe(async () => {
  await api(`/sessions/${selected}/attach`, {});
  $('native-info').hidden = true;
  await refresh();
});
function settingsOptions(element, options, selectedValue) {
  element.replaceChildren(
    ...[{ id: '', label: '请选择' }, ...options].map((o) => {
      const option = node('option', '', o.label);
      option.value = o.id;
      return option;
    }),
  );
  element.value = options.some((o) => o.id === selectedValue) ? selectedValue : '';
}
function settingsEfforts(value) {
  const model = settingsData?.capabilities.models.find((m) => m.id === $('settings-model').value);
  settingsOptions(
    $('settings-effort'),
    model?.efforts.map((e) => ({ id: e.id, label: `${e.id} · ${e.label}` })) || [],
    value,
  );
  $('settings-effort-label').hidden = !model?.efforts.length;
  $('settings-effort').required = !!model?.efforts.length;
}
async function loadMaintenance() {
  const target = maintenanceTarget,
    mode = maintenanceMode,
    generation = ++maintenanceGeneration;
  if (!target) return;
  $('maintenance-start').disabled = true;
  $('maintenance-error').textContent = '';
  $('maintenance-items').replaceChildren(node('p', 'footnote', '正在读取…'));
  try {
    const data = await api(`/sessions/${target}/${mode === 'compact' ? 'maintenance' : 'loops'}`);
    if (
      target !== maintenanceTarget ||
      mode !== maintenanceMode ||
      generation !== maintenanceGeneration ||
      !$('maintenance-dialog').open
    )
      return;
    maintenanceRevision = data.revision;
    $('maintenance-items').replaceChildren();
    if (mode === 'compact') {
      const can =
        data.canCompact &&
        data.hasNativeHistory &&
        !data.busy &&
        !['running', 'waiting', 'detached'].includes(data.status);
      $('maintenance-start').disabled = !can;
      $('maintenance-items').append(
        node(
          'p',
          '',
          !data.canCompact
            ? '此后端未接入原生压缩。'
            : !data.hasNativeHistory
              ? '尚无原生历史可压缩。'
              : data.operation === 'compact'
                ? '正在压缩，可关闭面板后点击“停止压缩”。'
                : can
                  ? '可以开始原生压缩。'
                  : '请先结束当前任务或审批，并交回原生终端。',
        ),
      );
      const token = data.tokenInformation;
      if (token)
        $('maintenance-items').append(
          node('p', '', `上下文：${token.context}`),
          node('p', 'footnote', `消耗：${token.total}。累计消耗不会因压缩减少。`),
        );
      const last = data.lastCompaction;
      if (last) {
        const label =
          {
            accepted: '已受理，尚未调用原生压缩',
            running: '原生压缩执行中',
            completed: '已完成',
            noop: '未执行压缩',
            failed: '失败',
            unconfirmed: '结果未确认',
          }[last.phase] || last.phase;
        const item = node('section', 'maintenance-item');
        item.append(
          node('strong', '', '最近压缩：' + label),
          node(
            'p',
            ['failed', 'unconfirmed'].includes(last.phase) ? 'form-error' : '',
            last.detail,
          ),
          node(
            'p',
            'footnote',
            `操作 ID：${last.id}${last.code ? ' · 诊断：' + last.code : ''}${last.rpcCode !== undefined ? ' · 原生错误码：' + last.rpcCode : ''}`,
          ),
        );
        if (last.tokens) {
          const before = last.tokens.before,
            after = last.tokens.after;
          item.append(
            node(
              'p',
              '',
              `上下文 tokens：${before === undefined ? '未上报' : before.toLocaleString('en-US')} → ${after === undefined ? '待原生更新' : after.toLocaleString('en-US')}`,
            ),
          );
        }
        $('maintenance-items').append(item);
      } else
        $('maintenance-items').append(
          node('p', 'footnote', '尚无压缩执行记录；打开面板不会开始压缩。'),
        );
    } else {
      for (const loop of data.entries) {
        const item = node('section', 'maintenance-item');
        item.append(
          node('strong', '', loop.label),
          node(
            'p',
            '',
            {
              active: '运行中',
              paused: '已暂停',
              blocked: '受阻',
              running: '执行中',
              queued: '排队中',
              waiting: '等待继续',
              review: '等待验收',
              usageLimited: '已达用量限制',
              budgetLimited: '已达预算限制',
            }[loop.status] || loop.status,
          ),
          node('p', '', loop.detail),
        );
        const stop = node('button', 'danger', '停止此项');
        stop.onclick = safe(async () => {
          stop.disabled = true;
          try {
            await api(`/sessions/${target}/loop-stop`, {
              loopId: loop.id,
              revision: data.revision,
            });
            if (maintenanceTarget === target) await loadMaintenance();
            await refresh();
          } finally {
            stop.disabled = false;
          }
        });
        item.append(stop);
        $('maintenance-items').append(item);
      }
      if (!data.entries.length)
        $('maintenance-items').append(node('p', '', '未发现已接通、尚未结束的自动继续项。'));
      if (!data.nativeSupported)
        $('maintenance-items').append(
          node('p', 'footnote', '此后端未接入原生 loop 取消；请在原生终端管理。'),
        );
      if (data.nativeError)
        $('maintenance-items').append(node('p', 'form-error', data.nativeError));
      $('maintenance-items').append(node('p', 'footnote', data.note));
    }
  } catch (error) {
    if (generation === maintenanceGeneration) $('maintenance-error').textContent = error.message;
  }
}
function openMaintenance(mode) {
  const session = state.sessions.find((s) => s.id === selected);
  if (!session) return;
  maintenanceTarget = session.id;
  maintenanceMode = mode;
  maintenanceRevision = undefined;
  $('maintenance-title').textContent = mode === 'compact' ? '压缩当前会话' : '循环管理';
  $('maintenance-target').textContent =
    `目标：${session.title || session.agent} · ${session.id.slice(0, 8)}`;
  $('maintenance-description').textContent =
    mode === 'compact'
      ? '原生 Agent 会调用模型总结较早内容，部分细节可能省略；保留同一原生会话、目录和设置，框架聊天记录不会删除。'
      : '停止所选调度 / 持续目标。停止当前一轮不会自动取消后续触发；未接通的脚本或插件循环须在其原生入口管理。';
  $('maintenance-start').hidden = mode !== 'compact';
  $('maintenance-dialog').showModal();
  void loadMaintenance();
}
let entryTarget,
  entryRevision,
  entryUnknown,
  entryGeneration = 0;
$('im-entry-open').onclick = safe(async () => {
  const session = state.sessions.find((s) => s.id === selected);
  if (!session?.imEntry) return;
  entryTarget = session.id;
  entryRevision = undefined;
  const generation = ++entryGeneration;
  $('im-entry-target').textContent =
    `任务：${session.title || session.id} · ${session.route.account}`;
  $('im-entry-error').textContent = '';
  $('im-entry-check').checked = false;
  $('im-entry-confirm').disabled = true;
  $('im-entry-dialog').showModal();
  const data = await api(`/sessions/${entryTarget}/im-entry`);
  if (generation !== entryGeneration || !$('im-entry-dialog').open) return;
  entryRevision = data.revision;
  entryUnknown = data.entry?.state === 'unknown';
  $('im-entry-check-label').hidden = !entryUnknown;
  $('im-entry-confirm').disabled = entryUnknown;
});
$('im-entry-check').onchange = () => {
  $('im-entry-confirm').disabled = entryUnknown && !$('im-entry-check').checked;
};
$('im-entry-cancel').onclick = () => {
  $('im-entry-dialog').close();
  entryGeneration++;
};
$('im-entry-confirm').onclick = safe(async () => {
  if (!entryTarget || !entryRevision) return;
  $('im-entry-confirm').disabled = true;
  try {
    await api(`/sessions/${entryTarget}/im-entry`, {
      revision: entryRevision,
      confirmedUnknown: entryUnknown && $('im-entry-check').checked,
    });
    $('im-entry-dialog').close();
    entryGeneration++;
    await refresh();
  } catch (error) {
    $('im-entry-error').textContent = error.message;
  }
});
let resetTarget,
  resetRevision,
  resetGeneration = 0;
$('reset-session').onclick = safe(async () => {
  const session = state.sessions.find((s) => s.id === selected);
  if (!session) return;
  resetTarget = session.id;
  resetRevision = undefined;
  const generation = ++resetGeneration;
  $('reset-target').textContent =
    `目标：${session.title || session.agent} · ${session.id.slice(0, 8)}${session.taskId ? ' · 保留任务及 Session ID，仅清空原生上下文' : ' · 创建新上下文，旧会话关闭并保留历史'}`;
  $('reset-error').textContent = '';
  $('reset-confirm').disabled = true;
  $('reset-dialog').showModal();
  const info = await api(`/sessions/${session.id}/reset`);
  if (generation !== resetGeneration || !$('reset-dialog').open) return;
  resetRevision = info.revision;
  $('reset-confirm').disabled = !info.canReset;
  $('reset-error').textContent = info.reason || '';
});
$('reset-cancel').onclick = () => {
  $('reset-dialog').close();
  resetGeneration++;
};
$('reset-confirm').onclick = safe(async () => {
  const target = resetTarget,
    revision = resetRevision;
  if (!target || !revision) return;
  $('reset-confirm').disabled = true;
  try {
    const fresh = await api(`/sessions/${target}/reset`, { revision });
    $('reset-dialog').close();
    resetGeneration++;
    await refresh();
    select(fresh.id);
  } catch (error) {
    $('reset-error').textContent = error.message;
  }
});
$('compact-session').onclick = () => openMaintenance('compact');
$('session-loops').onclick = () => openMaintenance('loops');
$('maintenance-refresh').onclick = () => void loadMaintenance();
$('maintenance-close').onclick = () => {
  $('maintenance-dialog').close();
  maintenanceGeneration++;
};
$('maintenance-start').onclick = safe(async () => {
  const target = maintenanceTarget,
    revision = maintenanceRevision,
    generation = maintenanceGeneration;
  if (!target || !revision) return;
  $('maintenance-start').disabled = true;
  try {
    await api(`/sessions/${target}/compact`, { revision });
    if (
      maintenanceTarget === target &&
      maintenanceMode === 'compact' &&
      maintenanceGeneration === generation
    )
      await loadMaintenance();
    await refresh();
  } catch (error) {
    if (maintenanceTarget === target && maintenanceGeneration === generation)
      $('maintenance-error').textContent = error.message;
    else showError(error);
  } finally {
    if (maintenanceTarget === target && maintenanceGeneration === generation)
      $('maintenance-start').disabled = false;
  }
});
$('workspace-settings').onclick = () => {
  const session = state.sessions.find((s) => s.id === selected);
  if (!session) return;
  workspaceTarget = session.id;
  $('workspace-path').value = session.workspace;
  $('workspace-target').textContent =
    `目标：${session.title || session.agent} · ${platformNames[session.route.platform]} · ${session.id.slice(0, 8)}`;
  $('workspace-error').textContent = '';
  $('workspace-dialog').showModal();
};
$('workspace-cancel').onclick = () => $('workspace-dialog').close();
$('workspace-form').onsubmit = (event) => {
  event.preventDefault();
  void (async () => {
    const target = workspaceTarget;
    if (!target) return;
    $('workspace-save').disabled = true;
    try {
      const session = await api(`/sessions/${target}/replace-workspace`, {
        workspace: $('workspace-path').value,
      });
      $('workspace-dialog').close();
      if (selected === target) select(session.id);
      else await refresh();
    } catch (error) {
      $('workspace-error').textContent = error.message;
    } finally {
      $('workspace-save').disabled = false;
    }
  })();
};
$('session-settings').onclick = safe(async () => {
  if (settingsLoading) return;
  settingsTarget = selected;
  const target = settingsTarget;
  settingsLoading = true;
  settingsData = undefined;
  $('settings-target').textContent =
    `${state.sessions.find((s) => s.id === target)?.agent} / ${target}`;
  $('settings-message').textContent = '正在读取 Agent 模型能力…';
  $('settings-save').disabled = true;
  settingsOptions($('settings-model'), []);
  settingsEfforts();
  $('settings-dialog').showModal();
  try {
    const data = await api(`/sessions/${target}/settings`);
    if (settingsTarget !== target || !$('settings-dialog').open) return;
    settingsData = data;
    if (data.capabilities.state !== 'ready')
      throw new Error(data.capabilities.error || '模型能力暂不可用，请重新打开设置。');
    const settings = data.pendingSettings?.settings ?? data.settings;
    settingsOptions($('settings-model'), data.capabilities.models, settings?.model);
    settingsEfforts(settings?.effort);
    $('settings-message').textContent = data.pendingSettings
      ? '模型设置已排队，下一轮生效'
      : data.settingsQueueResult?.message || '运行或等待时保存的模型设置将在下一轮生效。';
    $('settings-save').disabled = false;
  } catch (error) {
    $('settings-message').textContent = error.message;
  } finally {
    settingsLoading = false;
  }
});
$('settings-model').onchange = () =>
  settingsEfforts(
    settingsData?.capabilities.models.find((m) => m.id === $('settings-model').value)
      ?.defaultEffort,
  );
$('settings-cancel').onclick = () => $('settings-dialog').close();
$('settings-form').onsubmit = (event) => {
  event.preventDefault();
  void (async () => {
    if (!settingsData || !settingsTarget) return;
    $('settings-save').disabled = true;
    try {
      const effort = $('settings-effort').value;
      const result = await api(`/sessions/${settingsTarget}/settings`, {
        revision: settingsData.revision,
        settings: { model: $('settings-model').value, ...(effort ? { effort } : {}) },
      });
      if (result.queued) {
        settingsData.revision = result.settingsRevision;
        $('settings-message').textContent = '模型设置已排队，下一轮生效';
      } else $('settings-dialog').close();
      await refresh();
    } catch (error) {
      $('settings-message').textContent = error.message;
    } finally {
      $('settings-save').disabled = false;
    }
  })();
};
const consoleUI = createConsole({ api, refresh, selectSession: select, showError });
const updateGlobalInbox = createGlobalInbox();
let pollTimer,
  pollDelay,
  eventTimer,
  needsTranscript = false;
function schedulePoll() {
  const delay = sse.isConnected() ? 30_000 : 3_000;
  // Repeated connection failures must not keep postponing the fallback poll.
  if (pollTimer && delay === pollDelay) return;
  clearTimeout(pollTimer);
  pollDelay = delay;
  pollTimer = setTimeout(() => {
    pollTimer = undefined;
    void refresh(sse.isConnected() ? 'safety' : 'full');
    schedulePoll();
  }, delay);
}

function scheduleRefresh(transcript) {
  needsTranscript ||= transcript;
  eventTimer ??= setTimeout(() => {
    eventTimer = undefined;
    void refresh(needsTranscript ? 'full' : 'state');
    needsTranscript = false;
  }, 20);
}

function disconnect() {
  sse.stop();
  clearTimeout(pollTimer);
  clearTimeout(eventTimer);
  pollTimer = eventTimer = undefined;
  needsTranscript = false;
}

const sse = createSseClient({
  url: '/api/events/stream',
  getToken: () => token,
  onStatus(status) {
    if (status === 'unauthorized') {
      disconnect();
      if (!$('auth-dialog').open) $('auth-dialog').showModal();
      return;
    }
    schedulePoll();
    // Catch up even if the state projection and its ETag did not change.
    if (status === 'connected') scheduleRefresh(true);
  },
  onEvent(event) {
    if (
      event.type === 'transcript_event' &&
      event.sessionId !== selected &&
      ['assistant', 'response', 'agent_run'].includes(event.eventType)
    )
      consoleUI.markUnread?.(event.sessionId);
    if (event.type === 'heartbeat' || document.hidden) return;
    scheduleRefresh(event.type === 'transcript_event' && event.sessionId === selected);
  },
});
function reconnect() {
  if (!token || document.hidden || $('auth-dialog').open) return;
  sse.reconnectNow();
  schedulePoll();
  scheduleRefresh(true);
}
if (!token) $('auth-dialog').showModal();
else reconnect();
window.addEventListener('online', reconnect);
document.addEventListener('visibilitychange', () => {
  if (document.hidden) disconnect();
  else reconnect();
});
