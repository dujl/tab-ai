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
import { showAgentRelay } from '/agent-relay.js';
import {
  createApprovalPolicySaver,
  updateApprovalPolicyNotice,
  supportedApprovalOptions,
  futureTurnPresets,
  savedNotice,
} from '/approval-policy-save.js';
import { preserveConversationScroll } from '/transcript-scroll.js';
import {
  taskRecoveryState,
  reconciliationTarget,
  taskEventText,
  completedTaskActions,
  composerState,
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
  $('connection-bots').replaceChildren(
    ...channels.map((c) => {
      const status =
        { starting: '连接中', ready: '连接已启动', error: '连接异常' }[c.connection?.state] ||
        '状态未知';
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
  eventSignature = '',
  interactionSignature = '',
  polling = false;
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
  transcriptLoaded = false;
const transcriptRows = new Map();
$('transcript-stage').onchange = () => {
  transcriptStage = $('transcript-stage').value;
  transcriptRows.clear();
  transcriptCursor = undefined;
  transcriptLoaded = false;
  eventSignature = '';
  void refresh();
};
const drafts = new Map(),
  sending = new Set();
const unconfirmedInputs = new Map();
const draftVersions = new Map(),
  queuedInputs = new Set();
const selectedNode = (id) => state?.taskNodes?.find((n) => n.sessionId === id);
$('prompt').addEventListener('input', () => {
  if (!selected) return;
  if (!$('prompt').value.trim()) draftVersions.delete(selected);
  else if (!draftVersions.has(selected))
    draftVersions.set(selected, selectedNode(selected)?.inputVersion);
});
const approvalPolicyFeedback = new Map();
const taskRecoverySaving = new Set(),
  taskRecoveryFeedback = new Map();
const taskRecoveryDiagnoses = new Map(),
  taskRecoveryRequests = new Map();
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
async function api(path, data, signal) {
  try {
    const response = await fetch(`/api${path}`, {
      method: data === undefined ? 'GET' : 'POST',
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
    if (response.status === 401) {
      if (!$('auth-dialog').open) $('auth-dialog').showModal();
      throw new Error('访问令牌无效，请从本机终端获取。');
    }
    if (response.status === 304 && path === '/state' && stateCache?.token === token)
      return stateCache.value;
    const result = await response.json();
    if (path === '/state' && response.ok)
      stateCache = { token, etag: response.headers.get('etag'), value: result };
    if (!response.ok)
      throw Object.assign(new Error(result.error || '请求失败'), { status: response.status });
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
function setSelected(id) {
  if (selected === id) return;
  scopeConfirmation?.dialog.close();
  if (selected) drafts.set(selected, $('prompt').value);
  recoveryEvidenceDrafts.save($('task-recovery-evidence').value);
  $('task-recovery-evidence').value = '';
  selected = id;
  $('prompt').value = drafts.get(id) || '';
  eventSignature = '';
  interactionSignature = '';
  transcriptRows.clear();
  transcriptStage = '';
  transcriptStageOptions = '';
  $('transcript-stage').value = '';
  transcriptCursor = undefined;
  transcriptLoaded = false;
  $('messages').replaceChildren();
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
    tokenUsageUI.refresh($('token-usage-panel').hidden ? undefined : selected);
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
const switchingJobs = new Set();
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
  const signature = JSON.stringify([
    session.id,
    queue,
    canSwitch,
    waiting,
    switchingJobs.has(session.id),
  ]);
  if (queueSignature === signature) return;
  queueSignature = signature;
  panel.replaceChildren();
  if (!items.length) return;
  const pending = items.some((i) => i.priority) || switchingJobs.has(session.id);
  const caption = node('strong', '', '排队中 · ' + items.length + ' 条消息');
  caption.setAttribute('role', 'status');
  const hint = node(
    'span',
    '',
    waiting
      ? '请先在卡片处理审批或提问'
      : pending
        ? '已指定下一条，等待调度'
        : canSwitch
          ? '当前轮结束后依次执行'
          : '等待任务可执行',
  );
  const head = node('div', 'queue-head');
  head.append(caption, hint);
  panel.append(head);
  const list = node('ol', '');
  for (const [index, item] of items.entries()) {
    const row = node('li', '');
    const time = new Date(item.at);
    const stamp = node(
      'time',
      '',
      time.toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' }),
    );
    stamp.dateTime = time.toISOString();
    stamp.title = time.toLocaleString('zh-CN');
    const text = node('span', 'queue-text', item.text);
    row.append(node('span', '', item.priority ? '优先' : String(index + 1)), stamp, text);
    if (canSwitch && !pending) {
      const button = node('button', '', '中断并执行');
      button.type = 'button';
      button.title = '中断当前轮，优先执行这条消息，其他消息仍在队列中';
      button.onclick = safe(async () => {
        if (selected !== session.id || switchingJobs.has(session.id)) return;
        const confirmed = await confirmAction(
          '中断并执行',
          '中断当前执行并优先发送下面的消息？将沿用原会话，保留其他排队消息。已执行的操作不会回滚，远端命令可能仍在运行。\n\n' +
            item.text,
        );
        if (!confirmed) return;
        if (selected !== session.id || !button.isConnected)
          throw Error('当前轮次或队列已变化，请重新核对消息。');
        switchingJobs.add(session.id);
        button.disabled = true;
        try {
          await api('/sessions/' + session.id + '/interrupt-next', {
            runningId: queue.runningId,
            jobId: item.id,
          });
        } finally {
          switchingJobs.delete(session.id);
          queueSignature = '';
          await refresh();
        }
      });
      row.append(button);
    }
    list.append(row);
  }
  panel.append(list);
}
function renderState() {
  const session = state.sessions.find((s) => s.id === selected);
  renderApprovalPolicyFeedback(session);
  $('empty').hidden = !!session;
  $('workspace').hidden = !session;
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
  $('session-settings-summary').textContent = session.settings
    ? `${session.settings.model} · ${session.settings.effort || '无可选思考档位'}`
    : '沿用原生会话 / 本机配置';
  $('instructions-text').textContent = session.instructions || '未设置，沿用原生指令。';
  const busy = !!session.operation || ['running', 'waiting'].includes(session.status);
  const recovery = taskRecoveryState(session, task);
  const automaticRecovery =
    task?.state === 'blocked' &&
    state.taskNodes?.some((n) => n.taskId === task.id && n.presentation?.state === 'active');
  $('task-recovery').hidden = session.status === 'closed' || !recovery.needed || automaticRecovery;
  $('task-recovery-text').textContent = recovery.text;
  $('task-resume').disabled = !recovery.canResume || taskRecoverySaving.has(session.id);
  $('task-resume').textContent =
    recovery.action === 'model'
      ? '修正模型并继续'
      : recovery.action === 'reconcile'
        ? '核对后继续'
        : recovery.action === 'diagnose'
          ? '查看恢复条件'
          : '继续任务';
  $('task-diagnose').disabled = taskRecoverySaving.has(session.id);
  if (taskRecoverySaving.has(session.id)) $('task-resume').textContent = '处理中…';
  const diagnosis = taskRecoveryDiagnoses.get(session.id);
  const validDiagnosis =
    diagnosis?.failure?.id === task?.failure?.id &&
    diagnosis?.expectedRevision === (session.settingsRevision ?? 0) &&
    diagnosis?.expectedStageId === session.currentStageId;
  $('task-recovery-model').hidden =
    recovery.action !== 'model' || !validDiagnosis || !diagnosis.models.length;
  if (!$('task-recovery-model').hidden) {
    const signature = JSON.stringify([
      session.id,
      diagnosis.failure.id,
      diagnosis.expectedRevision,
      diagnosis.models,
    ]);
    if ($('task-recovery-model').dataset.signature !== signature) {
      $('task-recovery-model').replaceChildren();
      const empty = node('option', '', '选择可用模型');
      empty.value = '';
      $('task-recovery-model').append(empty);
      for (const model of diagnosis.models) {
        const option = node('option', '', model.label || model.id);
        option.value = model.id;
        $('task-recovery-model').append(option);
      }
      if (!session.settings || session.modelFallback)
        $('task-recovery-model').value = diagnosis.models.find((m) => m.isDefault)?.id || '';
      $('task-recovery-model').dataset.signature = signature;
    }
  }
  const needsEvidence = ['reconcile', 'diagnose'].includes(recovery.action);
  $('task-recovery-label').hidden = $('task-recovery-evidence').hidden = !needsEvidence;
  $('task-recovery-label').textContent =
    recovery.action === 'diagnose' ? '登录或授权变更说明（必填）' : '核对结果和继续位置（必填）';
  $('task-recovery-evidence').required = needsEvidence;
  $('task-recovery-evidence').readOnly = taskRecoverySaving.has(session.id);
  $('task-recovery-evidence').placeholder =
    recovery.action === 'diagnose'
      ? '说明已完成的登录或授权配置变更，再检查并继续'
      : '例如，已确认文件生成成功，请从校验文件开始，不要重复生成。';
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
  $('task-recovery-status').hidden = session.status === 'closed' || !recoveryFeedback;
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
    showAgentRelay(api, session.id, state.agentCatalog, () => void refresh());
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
  const compose = composerState(session, task, state.interactions);
  $('send').disabled = sending.has(session.id) || compose.disabled;
  $('prompt').placeholder = completed ? '输入问题或新的工作要求…' : '输入任务要求或后续指令…';
  if (!record?.presentation?.queuedJobs) queuedInputs.delete(session.id);
  const target =
    session.route.platform === 'local'
      ? ''
      : '结果将回传' + platformNames[session.route.platform] + '会话';
  const hint =
    record?.presentation?.warning && !compose.disabled
      ? '进展未确认，发送后可在队列中选择“中断并执行”。'
      : queuedInputs.has(session.id) && !compose.disabled && $('message-queue').hidden
        ? '补充已排队，当前轮结束后处理。'
        : state.delegatedQuestions?.some((q) => q.sessionId === session.id) &&
            !state.interactions.some((r) => r.sessionId === session.id)
          ? '等待父任务回答，可在卡片上接管。'
          : compose.hint;
  $('compose-hint').textContent =
    [hint, target].filter(Boolean).join(' · ') || 'Enter 发送，Shift + Enter 换行';
}
const messageFormats = new Map();
async function openWorkspaceDocument(reference, caller, stageId) {
  const params = new URLSearchParams({ path: reference.path });
  if (stageId) params.set('stageId', stageId);
  const doc = await api(`/sessions/${caller}/workspace-document?${params}`);
  if (selected !== caller) return;
  showReportDocument(doc, {
    onFileLink: (next) => void safe(() => openWorkspaceDocument(next, caller, stageId))(),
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
            void safe(() => openWorkspaceDocument(reference, caller, event.stageId))(),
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
function renderEvents(events, { prepend = false } = {}) {
  const signature = JSON.stringify(events);
  if (signature === eventSignature) return;
  eventSignature = signature;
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
        coveredUsers.add(JSON.parse(e.text).userEventId);
      } catch {}
    }

  for (const event of events) {
    if (['user', 'topic_summary_input'].includes(event.type) && coveredUsers.has(event.id))
      continue;
    if (event.type === 'agent_input') {
      try {
        const input = JSON.parse(event.text);
        if (inputs.has(input.runId)) inputs.get(input.runId).input = input;
        else {
          const row = { ...event, input };
          inputs.set(input.runId, row);
          visible.push(row);
        }
      } catch {}
    } else if (event.type === 'tool' || event.type === 'agent_tool') {
      try {
        const tool = JSON.parse(event.text);
        if (!tool.runId || !tool.id) continue;
        if (!groups.has(tool.runId)) {
          const group = { type: 'tools', id: tool.runId, stageId: event.stageId, tools: new Map() };
          groups.set(tool.runId, group);
          visible.push(group);
        }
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
      ].includes(event.type)
    )
      visible.push(event);
  }
  const stages = state.agentStageStates?.[selected] || [];
  let precedingStage;
  const withBoundaries = visible.flatMap((event) => {
    const key = event.stageId || 'legacy';
    if (key === precedingStage) return [event];
    precedingStage = key;
    const stage = stages.find((s) => s.id === event.stageId);
    return [
      {
        type: 'stage-boundary',
        label: stage
          ? `阶段 ${stage.ordinal} · ${stage.agent}`
          : event.stageId
            ? `执行阶段 · ${event.stageId.slice(0, 8)}`
            : '历史记录 · 未登记执行阶段',
      },
      event,
    ];
  });
  container.replaceChildren(
    ...(daily && stages.length === 1 && visible.every((e) => e.stageId === stages[0].id)
      ? visible
      : withBoundaries
    ).map((event) => {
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
          if (tool.input)
            detail.append(node('strong', '', '调用内容'), node('pre', '', tool.input));
          if (tool.output)
            detail.append(node('strong', '', '执行结果'), node('pre', '', tool.output));
          if (tool.exitCode !== undefined)
            detail.append(node('span', '', '退出码 ' + tool.exitCode));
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
          input.origin === 'task-coordination' || input.origin === 'child-report'
            ? 'report'
            : 'user',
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
            showReportDocument(await api(`/sessions/${caller}/reports/${h.reportId}/document`)),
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
              details.append(
                node('p', '', q.question + ' ' + entry.answer.answers[q.id].join('、')),
              );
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
    }),
  );
  const coverage = node(
    'p',
    'footnote',
    '展示框架实际提交的输入、公开回复和工具事件；原生未暴露的内部上下文不在此列，旧轮次可能缺少输入快照。',
  );
  if (!daily) container.prepend(coverage);
  if (transcriptCursor) {
    const more = node('button', '', '加载更早的对话'),
      caller = selected;
    more.onclick = safe(async () => {
      more.disabled = true;
      const stage = transcriptStage;
      const page = await api(
        `/sessions/${caller}/transcript?before=${transcriptCursor}${stage ? `&stage=${stage}` : ''}`,
      );
      if (caller !== selected || stage !== transcriptStage) return;
      for (const e of page.events) transcriptRows.set(e.id, e);
      transcriptCursor = page.nextBefore;
      eventSignature = '';
      renderEvents(
        [...transcriptRows.values()].sort((a, b) => a.id - b.id),
        { prepend: true },
      );
    });
    container.prepend(more);
  }
  if (!visible.length)
    container.append(
      node('p', 'empty-messages', '会话已就绪。发送第一条消息，让 Agent 开始工作。'),
    );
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
    submit();
  };
  dialog.onclose = () => {
    if (scopeConfirmation?.dialog === dialog) scopeConfirmation = undefined;
    dialog.remove();
  };
  actions.append(back, confirm);
  dialog.append(
    title,
    node('strong', '', request.approvalSummary?.operation || request.title),
    description,
    actions,
  );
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
      '从下一轮起生效，仅限这个会话。当前工具仍需单独决定。保留' +
        (boundary === 'workspace' ? '工作区写入沙箱。' : '只读沙箱。'),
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
    const data = await api(`/sessions/${target}/approval-policy?refresh=1`);
    if (!dialog.open || !card.isConnected) return;
    const presets = futureTurnPresets(data, boundary);
    if (!presets.length || data.pendingExecutionPolicy)
      throw Error('当前没有可用选项或已有排队设置，请查看审批策略。');
    const labels = { risk: '风险分级自动', ask: '按需人工确认', quiet: '免审批执行' };
    select.replaceChildren(...presets.map((id) => new Option(labels[id], id)));
    select.hidden = false;
    select.value = data.frameworkMode === 'manual' ? 'ask' : 'risk';
    select.onchange = () => {
      const quiet = select.value === 'quiet';
      save.disabled = !select.value;
      save.textContent = quiet ? '确认后续轮次免审批' : '保存';
      status.textContent = quiet
        ? '沙箱内的删除、脚本等高风险操作也可能直接执行。超出沙箱的操作可能失败。可随时在审批策略中改回。'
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
      const card = node('div', 'interaction');
      interactionCards.set(card, key);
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
        const heading = node('div', 'approval-heading');
        const expand = node('button', 'approval-expand', '展开审批');
        expand.onclick = () => showApprovalReader(card, request, expand);
        heading.append(node('h3', '', request.title), expand);
        card.append(heading);
      } else card.append(node('h3', '', request.title));
      const origin = state.sessions.find((s) => s.id === request.sessionId);
      card.append(
        node(
          'p',
          'footnote',
          `来自：${origin?.title || request.sessionId} · ${request.sessionId.slice(0, 8)}`,
        ),
      );
      const decide = safe(async (answer) => {
        const cards = [card, ...document.querySelectorAll('.interaction')].filter(
          (item) => item.dataset.requestId === request.id,
        );
        const buttons = [...new Set(cards.flatMap((item) => [...item.querySelectorAll('button')]))];
        if (approvalReaderRequest === request.id)
          $('approval-reader-status').textContent = '正在提交审批决定…';
        buttons.forEach((b) => (b.disabled = true));
        try {
          await api(`/sessions/${request.sessionId}/answer`, { id: request.id, answer });
          $('error').hidden = true;
          await refresh();
          if (approvalReaderRequest === request.id) closeApprovalReader();
        } catch (error) {
          if (approvalReaderRequest === request.id)
            $('approval-reader-status').textContent = error.message;
          throw error;
        } finally {
          buttons.forEach((b) => (b.disabled = false));
        }
      });
      if (request.elicitation) {
        if (request.kind === 'question')
          card.append(node('p', 'elicitation-detail', request.detail));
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
        card.append(node('p', 'approval-operation', summary?.operation || '原生工具请求'));
        if (summary) {
          const facts = node('dl', 'approval-facts');
          for (const fact of summary.facts) {
            facts.append(node('dt', '', fact.label), node('dd', '', fact.value));
          }
          card.append(facts);
          if (summary.caution) card.append(node('p', 'approval-caution', summary.caution));
        }
        const detail = node('details', 'approval-detail');
        detail.open = ['high', 'unknown'].includes(request.approvalRisk?.level);
        detail.append(node('summary', '', '查看完整请求'), node('pre', '', request.detail));
        card.append(
          detail,
          node(
            'p',
            'footnote',
            '摘要由程序提取，不能代表完整影响范围。授权范围以所选选项为准，仅此会话；超时不会自动批准。',
          ),
        );
        const actions = node('div', 'answers');
        if (request.approvalContext)
          card.append(
            node(
              'p',
              'footnote',
              `审批策略：${request.approvalContext.label}。${request.approvalContext.description}`,
            ),
          );
        if (request.approvalRisk)
          card.append(
            node(
              'p',
              'footnote',
              `风险：${{ low: '低', medium: '中', high: '高', unknown: '待判断' }[request.approvalRisk.level]} · ${request.approvalRisk.reason}`,
            ),
          );
        const options = supportedApprovalOptions(request);
        if (request.approvalOptions?.some((o) => o.id === 'auto'))
          card.append(node('p', 'footnote', '请在“审批策略”中单独设置自动审批。'));
        for (const option of options) {
          if (option.description)
            card.append(node('p', 'footnote', `${option.label}：${option.description}`));
          const b = node('button', option.id === 'allow' ? 'primary' : '', option.label);
          b.dataset.approvalOption = option.id;
          b.title = option.description || '';
          const submit = () =>
            decide(
              option.id === 'class'
                ? { allow: true, scope: 'class', offerId: request.approvalOffer?.id }
                : option.id === 'session'
                  ? { allow: true, scope: 'session' }
                  : option.id === 'cancel'
                    ? { allow: false, cancel: true }
                    : { allow: option.id === 'allow' },
            );
          b.onclick = ['class', 'session'].includes(option.id)
            ? () => confirmApprovalScope(card, request, option, submit)
            : submit;
          actions.append(b);
        }
        if (!options.some((o) => ['session', 'class'].includes(o.id)))
          card.append(node('p', 'footnote', '本次未提供会话内授权，不能扩大为“允许所有”。'));
        card.append(actions);
        if (request.futureTurnChoice) {
          const choose = node('button', 'future-turn-policy', '设置本会话后续轮次审批');
          choose.type = 'button';
          choose.onclick = () => chooseFutureTurns(card, request, origin);
          card.append(choose);
        }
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
            input.name = `${request.id}:${question.id}`;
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
            other?.value.trim()
              ? [other.value]
              : choices.filter((c) => c.checked).map((c) => c.value),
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
let approvalPolicyTarget,
  approvalPolicyData,
  approvalPolicyContext = 0;
function renderApprovalPolicyFeedback(session) {
  const panel = $('approval-policy-feedback');
  if (!session) {
    panel.hidden = true;
    return;
  }
  let notice = approvalPolicyFeedback.get(session.id);
  if (!approvalPolicyFeedback.has(session.id) && session.pendingExecutionPolicy)
    notice = {
      text: '审批策略已保存并排队，下一轮生效；当前轮保持不变。',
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
function showApprovalPolicyDescription() {
  const preset = $('execution-preset').value;
  for (const option of $('execution-boundary').options) {
    option.disabled =
      (preset === 'inherit' && option.value !== 'inherit') ||
      !!approvalPolicyData?.executionCapabilities?.unsupported?.some(
        (p) => p.preset === preset && p.boundary === option.value,
      );
  }
  if ($('execution-boundary').selectedOptions[0]?.disabled)
    $('execution-boundary').value = 'inherit';
  $('approval-advanced').hidden = preset !== 'legacy';
  $('execution-boundary-label').hidden = preset === 'legacy';
  $('execution-description').textContent =
    approvalPolicyData?.executionPresets?.find((p) => p.id === preset)?.description ||
    '保留并可调整现有审批设置；选择新执行策略前请读取 Agent 能力。';
  const framework = $('approval-framework-mode').value;
  $('approval-policy-description').textContent =
    approvalPolicyData?.frameworkModes.find((m) => m.id === framework)?.description || '';
  $('approval-native-settings').hidden = framework !== 'native';
  const custom = $('approval-native-source').value === 'session';
  $('approval-native-custom').hidden = !custom;
  $('approval-native-inherit').hidden = custom;
  $('approval-native-description').textContent =
    approvalPolicyData?.nativeModes.find((m) => m.id === $('approval-policy-mode').value)
      ?.description || '先读取当前 Agent 实际支持的选项；未核验的模式不展示。';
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
        approvalPolicyData = latest;
        renderGrantControls(latest);
        $('approval-policy-error').textContent = '';
      } catch (e) {
        if (context === approvalPolicyContext) $('approval-policy-error').textContent = e.message;
      } finally {
        b.disabled = false;
      }
    };
    return b;
  };
  controls.replaceChildren(
    node('strong', '', paused ? '框架自动批准已暂停' : '本轮授权 · ' + data.grants.length),
    update(
      paused ? '恢复框架自动批准' : '暂停框架自动批准',
      'approval-automation/' + (paused ? 'resume' : 'pause'),
    ),
    node(
      'p',
      'footnote',
      '暂停会撤销本轮授权。原生自行放行的操作不受影响。单独撤销授权不会关闭分级规则。' +
        (data.releasePending ? ' 原生许可等待本轮结束后清理。' : ''),
    ),
  );
  for (const g of data.grants) {
    const row = node(
      'div',
      '',
      g.label +
        ' · 本轮结束或 ' +
        new Date(g.expiresAt).toLocaleTimeString() +
        ' 失效 · 来源 ' +
        g.requestId.slice(0, 8) +
        (g.lastUsed ? ' · 最近使用 ' + new Date(g.lastUsed).toLocaleTimeString() : ''),
    );
    row.append(update('撤销', 'approval-grants/' + g.id + '/revoke'));
    controls.append(row);
  }
}
function renderApprovalPolicyData() {
  const data = approvalPolicyData;
  if (data.automation) renderGrantControls(data);
  const caps = data.executionCapabilities;
  const selectedPolicy = data.pendingExecutionPolicy ?? data.executionPolicy;
  $('execution-preset').replaceChildren(
    new Option('现有审批设置', 'legacy'),
    ...(data.executionPresets || [])
      .filter((p) => caps?.presets.includes(p.id) || p.id === selectedPolicy?.preset)
      .map((p) => new Option(p.label, p.id)),
  );
  $('execution-preset').value = selectedPolicy?.preset || 'legacy';
  $('execution-boundary').replaceChildren(
    ...(data.executionBoundaries || [])
      .filter((b) => caps?.boundaries.includes(b.id) || b.id === selectedPolicy?.boundary)
      .map((b) => new Option(b.label, b.id)),
  );
  $('execution-boundary').value = selectedPolicy?.boundary || 'inherit';
  $('execution-capabilities').textContent = caps
    ? `能力来源：${caps.source}。${caps.detail}`
    : '尚未读取当前 Agent 的执行能力；已有策略保持不变。';
  const update = data.pendingExecutionLabel
    ? `已排队：${data.pendingExecutionLabel}；当前轮不变。`
    : (data.executionPolicyQueueResult?.message ??
      (data.executionPolicy && !data.nativeState ? '待下一轮原生启动核验。' : ''));
  $('execution-current').textContent = `当前配置：${data.executionLabel}。${update}`;
  $('approval-policy-coverage').textContent =
    data.coverage +
    (data.legacyAuto ? ' 旧版全部自动允许已停止自动放行；请选择新的审批方式。' : '');
  $('approval-policy-mode').replaceChildren(
    ...data.nativeModes.filter((m) => m.id !== 'native').map((m) => new Option(m.label, m.id)),
  );
  $('approval-policy-mode').value = data.mode;
  const live = data.nativeState;
  $('approval-native-effective').textContent = live
    ? `最近原生回执：审批 ${live.policy || '未上报'} · 审查者 ${live.reviewer || '未上报'} · 沙箱 ${live.sandbox || '未上报'} · 网络 ${live.networkAccess === undefined ? '未上报' : live.networkAccess ? '允许' : '受限'} · 附加写根 ${live.writableRootCount ?? '未上报'}。${live.reused ? '沿用原实例回执。' : ''}${live.verification === 'launch-configured' ? '仅确认启动参数；完整原生权限未上报。' : ''}采样 ${new Date(live.at).toLocaleString()}；保存新设置后需下一轮回执确认。`
    : '原生实际生效设置：尚未确认。首次运行收到原生回执后更新，不从默认值推测。';
  showApprovalPolicyDescription();
}
$('execution-preset').onchange = () => {
  if ($('execution-preset').value === 'inherit') $('execution-boundary').value = 'inherit';
  showApprovalPolicyDescription();
};
$('execution-load').onclick = safe(async () => {
  const target = approvalPolicyTarget;
  $('execution-load').disabled = true;
  try {
    const data = await api(`/sessions/${target}/approval-policy?refresh=1`);
    if (target === approvalPolicyTarget) {
      approvalPolicyData = data;
      renderApprovalPolicyData();
    }
  } catch (error) {
    $('approval-policy-error').textContent = error.message;
  } finally {
    $('execution-load').disabled = false;
  }
});
$('approval-policy-mode').onchange = showApprovalPolicyDescription;
$('approval-framework-mode').onchange = () => {
  if ($('approval-framework-mode').value === 'native')
    $('approval-native-source').value = 'inherit';
  showApprovalPolicyDescription();
};
$('approval-native-source').onchange = showApprovalPolicyDescription;
const openApprovalPolicy = safe(async () => {
  const context = ++approvalPolicyContext;
  approvalPolicyTarget = selected;
  const target = approvalPolicyTarget;
  const data = await api(`/sessions/${target}/approval-policy`);
  if (target !== selected || context !== approvalPolicyContext) return;
  approvalPolicyData = data;
  $('approval-policy-target').textContent =
    `目标：${state.sessions.find((s) => s.id === target)?.title || target}`;
  $('approval-framework-mode').replaceChildren(
    ...approvalPolicyData.frameworkModes.map((m) => new Option(m.label, m.id)),
  );
  $('approval-framework-mode').value = approvalPolicyData.frameworkMode;
  $('approval-native-source').value = approvalPolicyData.nativeSource;
  renderApprovalPolicyData();
  $('approval-policy-error').textContent = '';
  $('approval-policy-dialog')
    .querySelectorAll('button, input, select, textarea')
    .forEach((control) => {
      control.disabled = false;
    });
  $('approval-policy-dialog').showModal();
});
$('approval-native-load').onclick = safe(async () => {
  const target = approvalPolicyTarget,
    button = $('approval-native-load');
  button.disabled = true;
  try {
    const data = await api(`/sessions/${target}/approval-policy?refresh=1`);
    if (target !== approvalPolicyTarget) return;
    approvalPolicyData = data;
    renderApprovalPolicyData();
  } catch {
    $('approval-policy-error').textContent = '原生选项读取失败；原设置未改变，可直接沿用原生配置。';
  } finally {
    button.disabled = false;
  }
});
$('approval-policy-open').onclick = openApprovalPolicy;
$('approval-policy-quick').onclick = openApprovalPolicy;
$('approval-policy-cancel').onclick = () => $('approval-policy-dialog').close();
$('approval-policy-feedback-open').onclick = openApprovalPolicy;
$('approval-policy-feedback-close').onclick = () => {
  approvalPolicyFeedback.set(selected, null);
  renderApprovalPolicyFeedback(state.sessions.find((s) => s.id === selected));
};
async function saveApprovalPolicy(revoke = false) {
  const target = approvalPolicyTarget,
    data = approvalPolicyData;
  if (!target || !data) return;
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
      close: () => $('approval-policy-dialog').close(),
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
    preset: $('execution-preset').value,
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
async function refreshQueuedApprovalPolicy() {
  const target = approvalPolicyTarget;
  const before = approvalPolicyData;
  if (!before || !target || target !== selected || !$('approval-policy-dialog').open) return;
  const live = state.sessions.find((s) => s.id === target);
  if (
    !live ||
    (live.pendingExecutionPolicy?.id === before.pendingExecutionRequestId &&
      live.executionPolicyQueueResult?.id === before.executionPolicyQueueResult?.id &&
      live.executionPolicyQueueResult?.state === before.executionPolicyQueueResult?.state)
  )
    return;
  const next = await api(`/sessions/${target}/approval-policy`).catch(() => undefined);
  if (
    next &&
    target === selected &&
    target === approvalPolicyTarget &&
    before === approvalPolicyData &&
    $('approval-policy-dialog').open
  ) {
    approvalPolicyData = next;
    $('approval-framework-mode').value = next.frameworkMode;
    $('approval-native-source').value = next.nativeSource;
    renderApprovalPolicyData();
  }
}
async function refresh() {
  if (!token || polling) return;
  polling = true;
  try {
    state = await api('/state');
    syncConnection(state.channels);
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
    tokenUsageUI.refresh($('token-usage-panel').hidden ? undefined : selected);
    if (!$('agent-plans-panel').hidden) agentPlansUI.refresh(selected);
    else agentPlansUI.hide();
    const recordsVisible = !$('records-panel').hidden;
    if (recordsVisible && state.executionRecords) executionRecordsUI.refresh(selected);
    else {
      executionRecordsUI.hide();
      if (recordsVisible)
        $('records-note').textContent = '记录服务正在等待空闲更新；当前审批仍可在上方处理。';
    }
    if (selected && !$('workspace').hidden) {
      const id = selected;
      const stages = state.agentStageStates?.[id] || [],
        signature = JSON.stringify(stages.map((s) => [s.id, s.ordinal, s.agent]));
      if (signature !== transcriptStageOptions) {
        transcriptStageOptions = signature;
        const all = node('option', '', '全部执行阶段');
        all.value = '';
        $('transcript-stage').replaceChildren(
          all,
          ...stages.map((s) => {
            const option = node('option', '', `阶段 ${s.ordinal} · ${s.agent}`);
            option.value = s.id;
            return option;
          }),
        );
        $('transcript-stage').value = transcriptStage;
      }
      const stage = transcriptStage;
      let page;
      try {
        page = await api(`/sessions/${id}/transcript${stage ? `?stage=${stage}` : ''}`);
      } catch (error) {
        if (error.status !== 404) throw error;
        page = { events: await api(`/sessions/${id}/events`) };
      }
      if (id === selected && stage === transcriptStage) {
        for (const e of page.events) transcriptRows.set(e.id, e);
        if (!transcriptLoaded) {
          transcriptCursor = page.nextBefore;
          transcriptLoaded = true;
        }
        renderEvents([...transcriptRows.values()].sort((a, b) => a.id - b.id));
      }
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
  }
}
$('auth-form').onsubmit = (event) => {
  event.preventDefault();
  consoleUI.clearPendingReviews();
  token = $('token-input').value.trim();
  sessionStorage.setItem('tab-ai-token', token);
  $('auth-dialog').close();
  $('error').hidden = true;
  void refresh();
};
$('composer').onsubmit = (event) => {
  event.preventDefault();
  if ($('composer').dataset.configLocked === 'true') return;
  const task = state?.tasks.find((t) => t.sessionId === selected);
  void safe(async () => {
    const id = selected,
      draft = $('prompt').value,
      text = draft,
      inputVersion = selectedNode(id)?.inputVersion;
    if (!id || !draft.trim() || sending.has(id) || $('send').disabled) return;
    if (inputVersion && draftVersions.get(id) && draftVersions.get(id) !== inputVersion) {
      const confirmed = await confirmAction(
        '发送消息',
        '编辑草稿时任务或交付版本已变化。确认将消息发送给当前版本？如已交付，发送将重新打开任务。',
      );
      if (!confirmed) return;
      if (
        selected !== id ||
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
      const previous = unconfirmedInputs.get(id);
      const key = previous?.text === text ? previous.key : taskCreationKey();
      unconfirmedInputs.set(id, { text, key });
      const response = await api(`/sessions/${id}/messages`, { text, key, inputVersion });
      if (response?.queued) queuedInputs.add(id);
      unconfirmedInputs.delete(id);
      if (task?.state === 'blocked')
        taskRecoveryFeedback.set(id, {
          text: '补充说明已保存到故障诊断；修正执行条件后会带入原任务。',
          at: Date.now(),
        });
      if (selected === id && $('prompt').value === draft) {
        $('prompt').value = '';
        drafts.delete(id);
        draftVersions.delete(id);
      } else if (selected !== id && drafts.get(id) === draft) {
        drafts.delete(id);
        draftVersions.delete(id);
      }
      $('error').hidden = true;
      await refresh();
    } finally {
      sending.delete(id);
      if (state) {
        renderState();
        consoleUI.render(state);
        tokenUsageUI.refresh($('token-usage-panel').hidden ? undefined : selected);
      }
    }
  })();
};
$('stop').onclick = safe(async () => {
  await api(`/sessions/${selected}/stop`, {});
  await refresh();
});
async function diagnoseTask(id, task) {
  const diagnosis = await api(`/tasks/${task.id}/diagnose`);
  taskRecoveryDiagnoses.set(id, diagnosis);
  if (selected === id) renderState();
  return diagnosis;
}
$('task-diagnose').onclick = safe(async () => {
  const id = selected,
    task = state.tasks.find((t) => t.sessionId === id);
  if (!task || taskRecoverySaving.has(id)) return;
  taskRecoverySaving.add(id);
  taskRecoveryFeedback.set(id, { text: '正在读取诊断信息…', at: Date.now() });
  renderState();
  try {
    const diagnosis = await diagnoseTask(id, task);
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
  if (!view.canResume || taskRecoverySaving.has(id)) return;
  const evidence = $('task-recovery-evidence').value;
  const target =
    view.action === 'reconcile' ? reconciliationTarget(session, task, evidence) : undefined;
  if (target?.error) {
    recoveryValidation(target.error);
    return;
  }
  if (view.action === 'diagnose' && !evidence.trim()) {
    recoveryValidation('请先填写已完成的登录或授权配置变更。');
    return;
  }
  recoveryValidation();
  taskRecoverySaving.add(id);
  taskRecoveryFeedback.set(id, {
    text: ['diagnose', 'model'].includes(view.action) ? '正在检查执行配置…' : '正在提交恢复请求…',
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
      const diagnosis = target ?? (await diagnoseTask(id, task));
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
      let action =
        view.action === 'model'
          ? 'model'
          : ['reconcile', 'diagnose'].includes(view.action)
            ? 'reconcile'
            : 'retry';
      let model;
      if (view.action === 'model') {
        model = $('task-recovery-model').value;
        if (!model) {
          taskRecoveryFeedback.set(id, {
            text: diagnosis.catalogError || '请选择当前账号的可用模型，再修正并继续。',
            at: Date.now(),
          });
          $('task-recovery-model').focus({ preventScroll: true });
          return;
        }
        if (
          (!session.settings || session.modelFallback) &&
          diagnosis.models.find((m) => m.id === model)?.isDefault
        )
          action = 'default-model';
      }
      if (action === 'reconcile' && !recoveryEvidenceDrafts.matches(id, diagnosis.failure.id))
        throw Error('失败记录已变化，请重新核对当前子任务的执行结果。');
      const text = target?.text ?? (action === 'reconcile' ? evidence.trim() : undefined);
      const signature = JSON.stringify([
        diagnosis.failure?.id,
        diagnosis.expectedStageId,
        diagnosis.expectedRevision,
        action,
        model,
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
        ...(action === 'model' ? { model } : {}),
        ...(text ? { text } : {}),
      });
      taskRecoveryFeedback.set(id, { text: result.recovery.message, at: result.recovery.at });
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
    settingsOptions($('settings-model'), data.capabilities.models, data.settings?.model);
    settingsEfforts(data.settings?.effort);
    $('settings-message').textContent = '选项来自当前 Agent；任务结束或退出原生终端后可保存。';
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
      await api(`/sessions/${settingsTarget}/settings`, {
        revision: settingsData.revision,
        settings: { model: $('settings-model').value, ...(effort ? { effort } : {}) },
      });
      $('settings-dialog').close();
      await refresh();
    } catch (error) {
      $('settings-message').textContent = error.message;
    } finally {
      $('settings-save').disabled = false;
    }
  })();
};
const consoleUI = createConsole({ api, refresh, selectSession: select, showError });
if (!token) $('auth-dialog').showModal();
else void refresh();
setInterval(() => {
  if (!document.hidden) void refresh();
}, 1500);
window.addEventListener('online', () => void refresh());
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) void refresh();
});
