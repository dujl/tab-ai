import { syncTextareaHeight } from './composer-enhancements.js';
import { hasWorkspaceWriter } from './workbench-extras.js';
import {
  createSplitPaneState,
  formatSplitStatus,
  pickWatchCandidate,
  splitWatchOptions,
} from './split-pane.js';
import { confirmAction } from './action-dialog.js';
import { presetLabels, boundaryLabels } from './approval-labels.js';
import {
  awaitingUserReview,
  isArchived,
  createWorkNavigation,
  conflictLabel,
  doneCount,
  recentAt,
  byProgress,
} from './work-navigation.js';
import { preserveConversationScroll } from './transcript-scroll.js';
import { createWorkSettings } from './work-settings.js';
import { appendNodeId, copyText, nodeIdentifiers, shortId, taskPath } from './task-structure.js';
import { createContinuity, chatLabel } from './continuity.js';
// /work shares the dashboard's authenticated state, transcript and task actions.
const $ = (id) => document.getElementById(id);
export const read = (key) => {
  try {
    return localStorage.getItem('tab-ai-work-' + key) || '';
  } catch {
    return '';
  }
};
export const save = (key, value) => {
  try {
    localStorage.setItem('tab-ai-work-' + key, value);
  } catch {}
};
const shortTime = (time) =>
  new Date(time).toLocaleString(
    'zh-CN',
    new Date(time).toDateString() === new Date().toDateString()
      ? { hour: '2-digit', minute: '2-digit' }
      : { month: 'short', day: 'numeric' },
  );
const dirName = (path) => path?.split(/[/\\]/).filter(Boolean).at(-1) || path;
const effortNames = {
  minimal: '最低',
  low: '低',
  medium: '中',
  high: '高',
  xhigh: '极高',
  max: '最高',
};

// Preserve the saved preference across narrow windows. Reserve enough space
// for the task tabs and composer even at the largest sidebar setting.
export function sidebarSize(available, preferred) {
  const min = 208;
  const max = Math.max(min, Math.min(520, available - 520));
  const initial = Math.min(280, Math.max(224, Math.round(available * 0.2)));
  const width = Number.isFinite(preferred) && preferred > 0 ? Math.round(preferred) : initial;
  return { min, max, width: Math.max(min, Math.min(width, max)) };
}

function setupWorkLayout(lookup) {
  const lookupAnchor = lookup.nextElementSibling;
  const body = document.body;
  const shell = document.querySelector('.shell');
  const split = $('work-split');
  const toggle = $('work-toggle-sidebar');
  const full = $('work-fullscreen');
  const desktop = matchMedia('(min-width: 761px)');
  let preferred = Number(read('sidebar-width'));
  let collapsed = read('sidebar-collapsed') === 'true';
  let beforeFullscreen = collapsed;
  let drag;
  function resize(value = preferred) {
    const { width, min, max } = sidebarSize(shell.clientWidth, value);
    shell.style.setProperty('--sidebar-width', width + 'px');
    split.setAttribute('aria-valuemin', min);
    split.setAttribute('aria-valuemax', max);
    split.setAttribute('aria-valuenow', width);
    split.setAttribute('aria-valuetext', width + ' 像素');
    return width;
  }
  function commit(value) {
    const width = resize(value);
    preferred = value === 0 ? 0 : width;
    save('sidebar-width', preferred || '');
  }
  function collapse(value) {
    const restore = preserveConversationScroll($('messages'));
    collapsed = value;
    body.classList.toggle('sidebar-collapsed', value);
    toggle.setAttribute('aria-expanded', String(!value));
    toggle.title = value ? '展开任务列表' : '收起任务列表';
    toggle.setAttribute('aria-label', toggle.title);
    restore();
  }
  toggle.onclick = () => {
    collapse(!collapsed);
    if (!body.classList.contains('work-focus')) save('sidebar-collapsed', String(collapsed));
  };
  split.onpointerdown = (e) => {
    if (e.button !== 0 || !e.isPrimary || drag) return;
    split.setPointerCapture(e.pointerId);
    const width = resize();
    drag = {
      id: e.pointerId,
      x: e.clientX,
      width,
      restore: preserveConversationScroll($('messages')),
    };
    body.classList.add('work-resizing');
  };
  const draggedWidth = (e) => Math.max(1, drag.width + e.clientX - drag.x);
  split.onpointermove = (e) => {
    if (drag?.id === e.pointerId) resize(draggedWidth(e));
  };
  function finish(e) {
    if (!drag || e.pointerId !== drag.id) return;
    if (e.type === 'pointerup' && e.clientX !== drag.x) commit(draggedWidth(e));
    else resize();
    body.classList.remove('work-resizing');
    drag.restore();
    drag = undefined;
  }
  split.onpointerup = split.onpointercancel = split.onlostpointercapture = finish;
  function setWidth(value) {
    const restore = preserveConversationScroll($('messages'));
    commit(value);
    restore();
  }
  split.ondblclick = () => setWidth(0);
  split.onkeydown = (e) => {
    const { width, min, max } = sidebarSize(shell.clientWidth, preferred);
    const step = e.shiftKey ? 40 : 10;
    const next = {
      ArrowLeft: width - step,
      ArrowRight: width + step,
      Home: min,
      End: max,
      Enter: 0,
    }[e.key];
    if (!Number.isFinite(next)) return;
    e.preventDefault();
    setWidth(next);
  };
  window.addEventListener('resize', () => resize());
  resize();
  collapse(collapsed);

  function focusMode(on) {
    const restore = preserveConversationScroll($('messages'));
    if (body.classList.contains('work-focus') !== on) {
      if (on) {
        beforeFullscreen = collapsed;
        collapse(false);
        $('session-browser').prepend(lookup);
      } else {
        lookupAnchor.before(lookup);
        collapse(beforeFullscreen);
      }
      body.classList.toggle('work-focus', on);
    }
    const label = on ? (document.fullscreenElement ? '退出全屏' : '退出专注') : '全屏';
    full.querySelector('span').textContent = label;
    full.title = on ? label + ' (Esc)' : '全屏显示工作台';
    full.setAttribute('aria-label', label);
    full.setAttribute('aria-pressed', String(on));
    restore();
  }
  const root = document.documentElement;
  document.addEventListener('fullscreenchange', () =>
    focusMode(document.fullscreenElement === root),
  );
  async function leave() {
    focusMode(false);
    if (document.fullscreenElement === root) {
      try {
        await document.exitFullscreen();
      } catch {
        // The browser may already be exiting fullscreen via Esc.
        focusMode(document.fullscreenElement === root);
      }
    }
  }
  full.onclick = async () => {
    if (body.classList.contains('work-focus')) return leave();
    try {
      await root.requestFullscreen({ navigationUI: 'hide' });
    } catch {
      // Keep the same page layout when the browser disallows native fullscreen.
      focusMode(true);
    }
  };
  document.addEventListener('keydown', (e) => {
    if (
      e.key === 'Escape' &&
      !e.defaultPrevented &&
      !e.isComposing &&
      body.classList.contains('work-focus') &&
      !document.querySelector('dialog[open]')
    )
      void leave();
  });
  focusMode(false);
  return function unfold() {
    if (desktop.matches) {
      if (collapsed) collapse(false);
    } else {
      $('session-browser').classList.remove('narrow-collapsed');
      $('toggle-browser').setAttribute('aria-expanded', 'true');
    }
  };
}

function setupWatchResizer(handle) {
  const shell = handle.parentElement;
  let ratio, drag;
  function resize(value, persist = true) {
    ratio = Math.max(35, Math.min(72, Math.round(value)));
    shell.style.setProperty('--split-watch-ratio', ratio / 100);
    handle.setAttribute('aria-valuenow', ratio);
    handle.setAttribute('aria-valuetext', ratio + '%');
    if (persist) save('split-ratio', ratio);
  }
  handle.setAttribute('aria-valuemin', 35);
  handle.setAttribute('aria-valuemax', 72);
  resize(Number(read('split-ratio')) || 58, false);
  handle.onpointerdown = (e) => {
    if (e.button !== 0 || !e.isPrimary || drag) return;
    handle.setPointerCapture(e.pointerId);
    const main = shell.querySelector('main');
    drag = {
      id: e.pointerId,
      x: e.clientX,
      ratio,
      width: main.offsetWidth + $('split-watch-pane').offsetWidth,
      restore: [main.querySelector('#messages'), $('split-watch-messages')].map((container) =>
        preserveConversationScroll(container, { scrollContainer: container }),
      ),
    };
    document.body.classList.add('work-resizing');
  };
  handle.onpointermove = (e) => {
    if (drag?.id === e.pointerId)
      resize(drag.ratio + ((e.clientX - drag.x) * 100) / drag.width, false);
  };
  handle.onlostpointercapture = (e) => {
    if (drag?.id !== e.pointerId) return;
    resize(ratio);
    drag.restore.forEach((restore) => restore());
    document.body.classList.remove('work-resizing');
    drag = null;
  };
  handle.ondblclick = () => resize(58);
  handle.onkeydown = (e) => {
    if (!['ArrowLeft', 'ArrowRight', 'Enter'].includes(e.key)) return;
    e.preventDefault();
    resize(e.key === 'Enter' ? 58 : ratio + (e.key === 'ArrowRight' ? 2 : -2));
  };
}

export function createSplitWatch({
  api,
  clearUnread,
  current,
  primary,
  transcript,
  select,
  openInbox,
  sessionDisplayTitle,
  sendMessage,
  sending,
  refresh,
  renderState,
  showError,
}) {
  const split = createSplitPaneState({ read, save });
  const pane = $('split-watch-pane'),
    resizer = $('split-watch-resizer'),
    stop = $('split-watch-stop'),
    messages = $('split-watch-messages'),
    toggle = $('work-split-watch'),
    picker = $('split-watch-select'),
    status = $('split-watch-status'),
    swap = $('split-watch-swap'),
    alert = $('split-watch-alert'),
    form = $('split-watch-form'),
    input = $('split-watch-input'),
    send = $('split-watch-send'),
    hint = $('split-watch-hint');
  const drafts = new Map();
  let pinned, choices, timer, error;
  const stopping = new Set();
  setupWatchResizer(resizer);
  stop.onclick = async () => {
    if (!pinned || stop.disabled) return;
    const id = pinned.id;
    stopping.add(id);
    stop.disabled = true;
    try {
      await api('/sessions/' + id + '/stop', {});
    } catch (err) {
      showError(err);
    } finally {
      await refresh();
      stopping.delete(id);
      sync();
    }
  };

  function updateStatus() {
    if (!pinned) return;
    const { label, tone, meta } = formatSplitStatus(pinned);
    status.dataset.tone = tone;
    const text = [label, meta].filter(Boolean).join(' · ');
    if (status.textContent !== text) status.textContent = status.title = text;
  }
  function sync() {
    const state = current();
    if (!state) return;
    const { sessions, tasks, interactions } = state;
    const selected = primary();
    const { open, sessionId } = split.reconcile(sessions, selected);
    const visible = !pane.hidden;
    if (visible !== open) {
      const restore = preserveConversationScroll($('messages'));
      pane.hidden = resizer.hidden = !open;
      document.body.classList.toggle('split-watch-open', open);
      toggle.setAttribute('aria-pressed', String(open));
      restore();
      clearInterval(timer);
      if (open) timer = setInterval(updateStatus, 1000);
    }
    const previous = pinned?.id,
      wasRunning = pinned?.status === 'running';
    pinned = open ? sessions.find((s) => s.id === sessionId) : undefined;
    if (previous !== pinned?.id) {
      transcript.reset(pinned?.id);
      input.value = drafts.get(pinned?.id)?.text || '';
      error = '';
      if (pinned) {
        clearUnread(pinned.id);
        void transcript.refresh().catch(showError);
      }
    }
    if (!open) return;
    if (pinned?.status === 'running' && (previous !== pinned.id || !wasRunning))
      void transcript.hydrateLiveStream().catch(showError);
    const options = splitWatchOptions(sessions, tasks, selected, sessionId, sessionDisplayTitle);
    stop.hidden = !pinned || (pinned.status !== 'running' && !pinned.operation);
    stop.disabled = stop.hidden || stopping.has(sessionId);
    transcript.setRunningHint(pinned?.status === 'running' ? pinned.activeRun || {} : null);
    const signature = JSON.stringify(options);
    if (signature !== choices) {
      choices = signature;
      const prompt = new Option(options.length ? '选择盯盘任务' : '暂无其他任务', '');
      prompt.disabled = true;
      picker.replaceChildren(prompt, ...options.map(([id, label]) => new Option(label, id)));
    }
    if (picker.value !== (sessionId || '')) picker.value = sessionId || '';
    picker.disabled = !options.length;
    swap.disabled = !selected || !pinned;
    status.hidden = form.hidden = !pinned;
    if (previous !== pinned?.id) syncTextareaHeight(input);
    const restore =
      previous && previous === pinned?.id
        ? preserveConversationScroll(messages, { scrollContainer: messages })
        : undefined;
    const pending =
      pinned &&
      interactions.find(
        (r) =>
          r.sessionId === sessionId &&
          ['question', 'approval'].includes(r.kind) &&
          (!Number.isFinite(r.expiresAt) || r.expiresAt > Date.now()),
      );
    alert.hidden = !pending;
    if (!pinned) return;
    updateStatus();
    if (pending)
      alert.querySelector('span').textContent =
        pending.kind === 'approval' ? '有待审批的操作' : '有待回答的问题';
    const task = tasks.find((task) => task.sessionId === sessionId);
    const canSteer = !!state.steerableRuns?.[sessionId];
    const compose = composerState(pinned, task, interactions, Date.now(), canSteer);
    send.disabled = compose.disabled || !!compose.recoveryAction || sending.has(sessionId);
    hint.textContent =
      error ||
      (compose.recoveryAction
        ? '请换到主栏恢复任务。'
        : canSteer && !compose.disabled
          ? 'Enter 追加到当前轮，Shift + Enter 换行'
          : compose.hint || 'Enter 发送，Shift + Enter 换行');
    hint.classList.toggle('form-error', !!error);
    restore?.();
  }
  toggle.onclick = () => {
    if (!current()) return;
    const { open } = split.toggle(pickWatchCandidate(current().sessions, primary()));
    sync();
    (open ? $('split-watch-close') : toggle).focus({ preventScroll: true });
  };
  $('split-watch-close').onclick = toggle.onclick;
  picker.onchange = () => {
    split.openWith(picker.value);
    sync();
  };
  swap.onclick = () => {
    const result = split.swap(primary());
    if (result) select(result.nextPrimary);
  };
  alert.querySelector('button').onclick = () => openInbox(pinned.id);
  document.addEventListener('keydown', (event) => {
    if (
      !event.altKey ||
      event.ctrlKey ||
      event.metaKey ||
      event.shiftKey ||
      event.repeat ||
      event.isComposing ||
      event.defaultPrevented ||
      (event.code !== 'KeyS' && event.key.toLowerCase() !== 's') ||
      event.target.isContentEditable ||
      event.target.closest?.('input, textarea, select') ||
      document.querySelector('dialog[open]')
    )
      return;
    event.preventDefault();
    toggle.click();
  });
  const version = (id) => current().taskNodes?.find((n) => n.sessionId === id)?.inputVersion;
  input.oninput = () => {
    syncTextareaHeight(input);
    const id = pinned.id;
    if (!input.value) drafts.delete(id);
    else drafts.set(id, { text: input.value, version: drafts.get(id)?.version ?? version(id) });
    if (error) {
      error = '';
      sync();
    }
  };
  input.onkeydown = (event) => {
    if (event.key !== 'Enter' || event.shiftKey || event.isComposing) return;
    event.preventDefault();
    if (!send.disabled) form.requestSubmit();
  };
  form.onsubmit = async (event) => {
    event.preventDefault();
    if (!pinned || send.disabled || !input.value.trim()) return;
    const id = pinned.id,
      text = input.value,
      inputVersion = version(id);
    const steerRunId = current().steerableRuns?.[id];
    const valid = () => pinned?.id === id && input.value === text && version(id) === inputVersion;
    sending.add(id);
    error = '';
    sync();
    try {
      const draft = drafts.get(id);
      if (draft?.version && draft.version !== inputVersion) {
        if (!(await confirmAction('发送消息', '任务或交付版本已变化，确认向当前版本发送？')))
          return;
        if (!valid()) throw Error('任务或草稿已变化，消息未发送。');
      }
      if (!(await sendMessage(id, text, inputVersion, steerRunId, valid, 'message'))) return;
      if (drafts.get(id)?.text === text) drafts.delete(id);
      if (pinned?.id === id && input.value === text) {
        input.value = '';
        syncTextareaHeight(input);
      }
      await refresh();
    } catch (err) {
      if (pinned?.id === id) error = err.message;
      else showError(err);
    } finally {
      sending.delete(id);
      renderState();
    }
  };
  return {
    sync,
    pin(id) {
      // An Activity card can also be the current primary session.
      if (id === primary()) {
        const other = pinned?.id || pickWatchCandidate(current().sessions, id);
        if (!other) return showError(new Error('没有可作为主栏的其他会话。'));
        split.openWith(id);
        select(other);
      } else {
        split.openWith(id);
        sync();
      }
    },
    get sessionId() {
      return pinned?.id;
    },
  };
}

export function createWorkbench({
  onPinWatch,
  unread,
  api,
  refresh,
  selectSession,
  taskCreationKey,
  showError,
  sessionDisplayTitle,
  platforms,
  current,
  search,
  historySearch,
  filters,
  clearFilters,
  buttons: { el, button, field },
  choose,
}) {
  document.body.classList.add('workbench');
  document.title = 'Workbench · tab-ai';
  $('client-name').textContent = 'Workbench';
  $('overview-label').textContent = 'Activity';
  const empty = $('empty');
  const badge = el('img', 'work-badge');
  badge.src = '/tab-ai.png';
  badge.alt = '';
  empty.prepend(badge);
  empty.querySelector('h2').textContent = '开始第一项任务';
  empty.querySelector('p').textContent =
    '选择工作目录和执行者。关联机器人后，就能在已授权的聊天中继续任务。';
  const setup = el('a', 'button-link', '接入机器人 ↗');
  setup.href = '/setup';
  const welcome = el('div', 'work-presets');
  welcome.append($('empty-new'), setup);
  empty.append(welcome);
  const brand = document.querySelector('.brand');
  brand.href = '/work';
  const lookup = document.querySelector('.work-lookup');
  search.placeholder = '搜索任务或对话';
  const shortcut = lookup.querySelector('kbd');
  if (!/Mac|iPhone|iPad/.test(navigator.platform)) shortcut.textContent = 'Ctrl K';
  shortcut.before(search);
  const chatContinuity = createContinuity({
    api,
    refresh,
    current,
    selectSession,
    platforms,
    el,
    button,
  });
  const unfold = setupWorkLayout(lookup);
  const filter = el('details', 'work-filter');
  filters.before(filter);
  filter.append(el('summary', '', '筛选'), filters);
  filters.querySelector('.task-list-scope').remove();
  filters.querySelector('.task-scope-label').remove();
  const rail = document.querySelector('.aside-bottom');
  rail.replaceChildren(document.querySelector('.connection'));
  $('new').append(el('kbd', '', '⌥ N'));
  const context = $('task-context'),
    info = el('section', 'work-info'),
    graph = el('div', 'work-children');
  const heading = el('div', 'work-path'),
    trail = el('div', 'work-trail');
  heading.id = 'work-heading';
  const foldedChildren = new Set();
  const title = $('title'),
    status = el('span', 'work-status'),
    line = title.parentElement;
  line.append(status);
  $('subtitle').before(heading);
  line.before(trail);
  const meta = el('div', 'work-meta');
  const detailsTab = $('task-tabs').querySelector('[data-tab="details"]');
  info.hidden = true;
  info.id = 'work-info';
  info.setAttribute('aria-label', detailsTab.textContent);
  detailsTab.setAttribute('aria-controls', info.id);
  info.append(
    meta,
    document.querySelector('.session-hierarchy-actions'),
    $('token-usage-panel'),
    document.querySelector('.session-tools'),
  );
  context.prepend(graph);
  context.append($('approval-policy-feedback'), $('native-info'));
  context.after(info);
  const toolbar = document.querySelector('#workspace .toolbar');
  const stop = $('stop');
  stop.type = 'button';
  $('compose-actions').before(stop);
  info.append(toolbar);
  const actions = el('div', 'work-actions');
  const add = button('＋ 子任务', () => $('create-child-session').click());
  const more = el('details', 'work-management'),
    menu = el('div', '');
  more.append(el('summary', '', '更多'), menu);
  menu.append(
    $('pause-task'),
    $('close-session'),
    el('small', '', '归档会停止当前轮并关闭会话；存在未结束子任务时可选择一并归档。'),
  );
  actions.append(
    $('continue-from-task'),
    $('open-session'),
    $('close-descendants'),
    $('attach'),
    add,
    more,
  );
  document.addEventListener('pointerdown', (event) => {
    if (!more.contains(event.target)) more.open = false;
  });
  more.addEventListener('keydown', (event) => {
    if (event.key === 'Escape') more.open = false;
  });
  menu.addEventListener('click', () => {
    more.open = false;
  });
  document.querySelector('.task-context-bar').append(actions);
  $('session-settings').hidden = true;
  toolbar.append($('agent-relay'));
  const sourceLabel = (n) =>
    n.route.platform === 'local' ? '工作台' : platforms[n.route.platform] || n.route.platform;
  const name = (id) => current().agentCatalog.find((a) => a.id === id)?.name || id;
  const drafts = new Map();
  let selected, lastSummary, lastView;
  $('prompt').addEventListener('input', () => {
    if (!selected) return;
    drafts.set(selected, $('prompt').value.trim().length > 0);
    markDrafts();
  });
  function markDrafts() {
    for (const entry of $('sessions').querySelectorAll('[data-node-key]')) {
      entry.classList.toggle('has-draft', !!drafts.get(entry.dataset.nodeKey));
    }
  }
  search.addEventListener('input', unfold);
  search.addEventListener('keydown', (e) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (e.key === 'Enter' || e.key === 'ArrowDown') {
      e.preventDefault();
      historySearch.whenReady(() => {
        if (document.activeElement !== search) return;
        const first = $('sessions').querySelector('[data-node-key]:not([data-path-only])');
        if (e.key === 'Enter') first?.click();
        else first?.focus();
      });
    }
    if (e.key === 'Escape') {
      search.value = '';
      search.oninput();
      search.blur();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.isComposing || e.repeat || document.querySelector('dialog[open]')) return;
    if (
      e.altKey &&
      !e.ctrlKey &&
      !e.metaKey &&
      !e.shiftKey &&
      /^Digit[1-9]$/.test(e.code) &&
      e.keyCode !== 229
    ) {
      if (navigation.jump(Number(e.code.slice(-1)) - 1)) e.preventDefault();
    }
  });
  const navigation = createWorkNavigation({
    onPinWatch,
    unread,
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
  });
  const settings = createWorkSettings({ api, refresh, el, button, name, effortNames });
  const { sidebar } = navigation;
  line.append(navigation.pin, navigation.locate);
  function copyIdButton(kind, id, label = '复制') {
    let timer;
    const copy = button(
      label,
      async () => {
        const copied = await copyText(id);
        clearTimeout(timer);
        copy.style.width = copy.offsetWidth + 'px';
        copy.textContent = copied ? '已复制' : '失败';
        timer = setTimeout(() => {
          copy.textContent = label;
          copy.style.width = '';
        }, 1400);
      },
      'work-id-badge',
    );
    copy.dataset.copyId = id;
    copy.title = '点击复制完整' + kind + ' ID：' + id;
    copy.setAttribute('aria-live', 'polite');
    return copy;
  }
  function idField(kind, id) {
    const row = el('div', 'detail-field');
    const value = el('dd', 'work-id-row');
    value.append(el('code', 'work-id-full', id), copyIdButton(kind, id));
    row.append(el('dt', '', kind + ' ID'), value);
    return row;
  }
  function displayOrigin(n) {
    const s = n.session;
    const channel = current().channels.find((c) => c.id === n.route.account);
    if (n.route.platform === 'local') {
      meta.append(button('查看聊天入口', chatContinuity.open));
      return;
    }
    meta.append(
      el(
        'p',
        '',
        [sourceLabel(n), channel?.displayName, s?.imEntry?.detail].filter(Boolean).join(' · '),
      ),
    );
    if (n.task?.link && /^https:\/\/applink\.(feishu\.cn|larksuite\.com)\//.test(n.task.link)) {
      const a = el('a', 'button-link', '进入飞书话题 ↗');
      a.href = n.task.link;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      meta.append(a);
    } else if (s && ['wechat', 'dingtalk', 'wecom'].includes(n.route.platform)) {
      const cmd = '/tab to ' + shortId(s.id) + ' ';
      const command = el('code', '', cmd + '补充要求');
      const copy = button('复制定向命令', async () => {
        copy.textContent = (await copyText(cmd)) ? '已复制' : '请选择左侧命令复制';
      });
      meta.append(command, copy);
    }
  }
  function render({ tree, view, tab, node: n, nodeState, inbox }) {
    chatContinuity.update(view === 'tasks' ? n : undefined);
    const state = current(),
      show = view === 'tasks' && !!n;
    settings(show && tab === 'conversation' ? n : undefined, state);
    trail.hidden = navigation.pin.hidden = !show;
    if (!show) navigation.locate.hidden = true;
    else navigation.locate.hidden = navigation.inTree();
    document.body.dataset.view = view;
    const count = inbox.attention.length;
    const badge = $('activity-count');
    badge.hidden = !count;
    badge.textContent = count > 99 ? '99+' : count ? String(count) : '';
    badge.parentElement.title = count ? '任务动态 · ' + count + ' 个任务待我处理' : '任务动态';
    if (view === 'overview') {
      title.textContent = 'Activity';
      $('subtitle').textContent = '按最近推进时间查看任务，处理待审批和待回答的请求。';
      const recent = $('recent-tasks');
      recent.previousElementSibling.querySelector('h2').textContent = '最近推进';
      recent.replaceChildren(
        ...[...tree.nodes.values()]
          .sort(byProgress)
          .slice(0, 30)
          .map((item) => {
            const row = button('', () => choose(item), 'work-update');
            const metadata = el('span');
            appendNodeId(metadata, item);
            metadata.append(
              [
                name(item.agent),
                sourceLabel(item),
                nodeState(item),
                shortTime(recentAt(item)),
              ].join(' · '),
            );
            row.append(el('strong', '', item.title), metadata);
            return row;
          }),
      );
    }
    info.hidden = !show || tab !== 'details';
    heading.hidden = status.hidden = !show;
    if (!show && view === 'tasks') title.textContent = '任务工作台';
    if (!show) {
      lastSummary = undefined;
      lastView = view;
      return;
    }
    actions.hidden = !n.session;
    more.hidden = $('pause-task').hidden && $('close-session').hidden;
    if (n.key !== selected || lastView !== view) {
      more.open = false;
      selected = n.key;
      save('last', n.key);
      lastView = view;
    }
    drafts.set(n.key, !!$('prompt').value.trim());
    markDrafts();
    const s = n.session;
    const worktree = s?.worktree || n.record?.worktree;
    const conflict = state.workspaceConflicts?.[s?.id];
    const signature = JSON.stringify([
      n.key,
      tab,
      n.record,
      n.displayState,
      n.pendingReview,
      taskPath(tree, n.key).map((p) => p.title),
      s?.settings,
      s?.status,
      s?.imEntry,
      worktree,
      conflict,
      n.task?.link,
      n.children.map((c) => [c.key, c.record, c.agent, c.displayState]),
      state.interactions,
      state.channels,
      state.agentStageStates?.[s?.id],
    ]);
    if (signature === lastSummary) return;
    lastSummary = signature;
    status.dataset.state = n.displayState;
    status.title = taskStatusDetail(n);
    status.textContent = nodeState(n);
    trail.replaceChildren();
    const ancestors = taskPath(tree, n.key).slice(0, -1);
    for (const p of ancestors) {
      const jump = button(p.title, () => choose(p));
      jump.title = p.title;
      trail.append(jump, el('span', '', '›'));
    }
    trail.append(el('span', '', ancestors.length ? '子任务' : '主任务'));
    heading.replaceChildren();
    const directory = n.record.workspace || s?.workspace;
    const folder = button(dirName(directory) || '工作目录', () => {
      if (s) $('workspace-settings').click();
      else detailsTab.click();
    });
    folder.title = directory || '工作目录';
    const channel = state.channels.find((c) => c.id === n.route.account);
    const origin = button([sourceLabel(n), channel?.displayName].filter(Boolean).join(' · '), () =>
      detailsTab.click(),
    );
    heading.append(folder, el('span', '', '来源'), origin);
    if (worktree) {
      const badge = button(
        'Worktree · ' + worktree.branch,
        () => {
          const toggle = $('work-diff-toggle');
          if ($('diff-drawer').hidden) toggle.click();
          else $('diff-close').focus();
        },
        'work-tree-badge',
      );
      badge.disabled = !s;
      badge.title = worktree.repoRoot;
      heading.append(badge);
    }
    if (conflict) heading.append(el('span', 'work-conflict', conflictLabel(conflict)));
    const action = n.record.presentation?.action;
    if (action === 'held')
      heading.prepend(
        button('核对暂存工作', () => selectSession(s.id, n.task.id, { tab: 'results' })),
      );
    if (action === 'dependency' && n.parentKey) {
      const parent = tree.nodes.get(n.parentKey);
      if (parent?.session)
        heading.prepend(
          button('到父任务调整计划', () =>
            selectSession(parent.session.id, parent.task.id, { tab: 'conversation' }),
          ),
        );
    }
    const stage = state.agentStageStates?.[s?.id]?.find((t) => t.id === s?.currentStageId);
    if (stage?.ordinal > 1) heading.append(el('span', '', '第 ' + stage.ordinal + ' 阶段'));
    const ids = nodeIdentifiers(n);
    if (ids.taskId)
      heading.append(
        copyIdButton('任务', ids.taskId, ids.distinctSession ? '任务 ' + ids.badge : ids.badge),
      );
    if (ids.sessionId && (!ids.taskId || ids.distinctSession))
      heading.append(
        copyIdButton(
          '会话',
          ids.sessionId,
          ids.distinctSession ? '会话 #' + ids.sessionShort : ids.badge,
        ),
      );
    const total = n.children.length;
    add.hidden = !s || tab === 'conversation' || tab === 'details';
    add.disabled = !!n.anomaly || n.task?.state === 'cancelled';
    $('task-tabs').querySelector('[data-tab="structure"]').textContent =
      '子任务' + (total ? '  ' + total : '');
    graph.hidden = tab !== 'conversation' || !total;
    graph.replaceChildren();
    if (!graph.hidden) {
      const list = el('div', 'direct-children');
      const collapse = button(
        '',
        () => {
          if (foldedChildren.has(n.key)) foldedChildren.delete(n.key);
          else foldedChildren.add(n.key);
          draw();
        },
        'work-child-toggle',
      );
      const draw = () => {
        const open = !foldedChildren.has(n.key);
        collapse.textContent = (open ? '⌄' : '›') + '  直接子任务 ' + total;
        collapse.setAttribute('aria-expanded', String(open));
        list.hidden = !open;
      };
      draw();
      const head = el('div', 'work-child-head');
      head.append(collapse, el('span', '', '已完成 ' + doneCount(n) + ' 项'));
      if (total > 3)
        head.append(
          button(
            '查看全部 ' + total + ' 项',
            () => $('task-tabs').querySelector('[data-tab="structure"]').click(),
            'work-more',
          ),
        );
      for (const child of n.children.slice(0, 3)) {
        const branch = inbox.branches.get(child.key);
        const reason = branch || child.displayState === 'attention';
        const label = branch?.label || nodeState(child);
        const row = button('', () => choose(child), 'direct-child');
        row.append(el('strong', '', child.title));
        appendNodeId(row, child);
        row.append(el('span', reason ? 'flow-pending' : '', label), el('span', '', '›'));
        list.append(row);
      }
      graph.append(head, list);
    }
    const fields = el('dl');
    fields.append(
      field('任务目标', n.record.objective || '目标待明确，可在对话中补充。'),
      field('当前状态', status.title || status.textContent),
      field('工作目录', directory || '未指定'),
    );
    if (worktree) fields.append(field('独立工作树', worktree.branch + ' · ' + worktree.repoRoot));
    if (ids.taskId) fields.append(idField('任务', ids.taskId));
    if (ids.sessionId) fields.append(idField('会话', ids.sessionId));
    meta.replaceChildren(fields);
    const presentation = n.record.presentation;
    if (presentation?.state) {
      const diagnosis = el('details', 'work-diagnostics');
      diagnosis.append(
        el('summary', '', '运行详情'),
        el(
          'p',
          '',
          '目标 ' +
            n.record.goalState +
            ' · 会话 ' +
            n.record.executionState +
            (n.record.acceptance ? ' · 验收 ' + n.record.acceptance.state : ''),
        ),
        el(
          'p',
          '',
          '执行中 ' +
            presentation.runningJobs +
            ' · 队列 ' +
            presentation.queuedJobs +
            ' · 活跃子任务 ' +
            presentation.activeChildren +
            ' · 下级待办 ' +
            presentation.descendantActions,
        ),
      );
      if (n.record.lastProgressAt)
        diagnosis.append(
          el('p', '', '最近进展 ' + new Date(n.record.lastProgressAt).toLocaleString('zh-CN')),
        );
      meta.append(diagnosis);
    }
    displayOrigin(n);
    toolbar.hidden = !s;
    document.querySelector('.session-tools').hidden = !s;
  }
  const create = setupCreation({
    api,
    current,
    selectSession,
    refresh,
    platforms,
    sessionDisplayTitle,
    taskCreationKey,
    showError,
    sourceLabel,
    revealSelected: navigation.revealSelected,
  });
  return {
    sidebar,
    redrawUnread: navigation.redrawUnread,
    render,
    create,
    lastKey: () => read('last'),
  };
}

// One status per task across navigation, filters, headings and child lists.
// Native session and acceptance states are retained for diagnostics and controls.
export const taskStatusLabels = {
  ready: '待开始',
  active: '进行中',
  attention: '待我处理',
  paused: '已暂停',
  completed: '已完成',
  archived: '已归档',
  cancelled: '已取消',
};

export function taskDisplayLabel(n) {
  return taskStatusLabels[n.displayState];
}

// Older servers have no recovery action for interrupted interactive sessions.
export function executionIssue(n) {
  if (
    isArchived(n) ||
    n.session?.stopped ||
    n.session?.operation ||
    ['completed', 'paused', 'user_review'].includes(n.record?.goalState) ||
    ['completed', 'paused'].includes(n.task?.state)
  )
    return '';
  if (n.session?.status === 'error') return '上轮执行出错，核对记录后可发送消息继续';
  if (n.session?.status === 'interrupted') return '上轮意外中断，核对进度后可发送消息继续';
  return '';
}

export function taskDisplayState(n, needsInput) {
  if (n.task?.state === 'cancelled' || n.record?.goalState === 'cancelled') return 'cancelled';
  if (isArchived(n)) return 'archived';
  const { record, session, task } = n;
  const goal = record.goalState;
  if (needsInput) return 'attention';
  const p = record.presentation;
  if (p?.state) {
    if (p.action === 'request' && needsInput === false) return p.runningJobs ? 'active' : 'paused';
    if (p.state === 'pending') return executionIssue(n) ? 'attention' : 'paused';
    return p.state;
  }
  // Earlier servers supply only the current turn warning.
  if (p?.warning && session?.status === 'running')
    return p.warning.extended ? 'active' : 'attention';
  if (goal === 'completed' && !awaitingUserReview(task)) return 'completed';
  if (session?.status === 'running' || session?.operation) return 'active';
  if (session?.status === 'waiting') return 'paused';
  if (session?.status === 'detached') return 'paused';
  if (goal === 'user_review' || awaitingUserReview(task)) return 'attention';
  if (goal === 'paused' || session?.stopped) return 'paused';
  if (goal === 'blocked' || task?.heldJobs || acceptanceNeedsUser(record) || executionIssue(n))
    return 'attention';
  if (goal === 'needs_goal' || task?.deferred) return 'ready';
  if (
    goal === 'provisioning' ||
    goal === 'queued' ||
    (goal === 'review' &&
      (['running', 'queued'].includes(record.acceptance?.state) || record.acceptance?.retryable))
  )
    return 'active';
  return 'paused';
}

export function taskStatusDetail(n) {
  if (isArchived(n)) return '';
  const { record, session, task } = n;
  const p = record.presentation;
  if (p?.action === 'request' && n.displayState !== 'attention') return '正在核对交互结果';
  if (!p || p.state === 'pending') {
    const issue = executionIssue(n);
    if (issue) return issue;
  }
  if (p?.state) return p.detail;
  if (p?.warning && session?.status === 'running')
    return p.warning.extended ? '已延长等待，进展未确认' : '进展未确认';
  if (session?.status === 'waiting')
    return n.displayState === 'attention' ? '请处理审批或回答问题。' : '正在核对交互结果';
  if (n.pendingReview) return '本页已暂存验收确认，等待服务更新。';
  if (awaitingUserReview(task) && (session?.status === 'running' || session?.operation))
    return '当前操作结束后即可验收交付。';
  if (session?.status === 'detached') return '正在原生终端中操作，退出后交回即可继续。';
  if (record.goalState === 'user_review' || awaitingUserReview(task))
    return '交付已提交，等待你验收。';
  if (session?.stopped) return '已手动停止，需确认后继续。';
  if (record.goalState === 'completed' || record.goalState === 'cancelled') return '';
  if (task?.heldJobs) return '自动工作已暂存，核对后可继续任务。';
  if (task?.followUpAnswered) return '上次交付后有追问，任务已重新打开，可继续补充要求。';
  if (session?.pendingInitialTask) return '请确认首条要求并开始任务。';
  if (record.goalState === 'needs_goal') return '补充目标后即可开始。';
  if (task?.deferred) return '发送第一条要求后开始。';
  return (
    taskAcceptanceText(record) ||
    {
      provisioning: '正在创建任务。',
      queued: '任务已排队，等待执行。',
      review: '等待父任务验收。',
      waiting: '本轮已结束，等待后续结果或补充要求。',
    }[record.goalState] ||
    ''
  );
}

export function completedTaskActions(session, task) {
  const completed = task ? task.state === 'completed' : session.topicCompleted;
  return !!completed && !['closed', 'detached'].includes(session.status);
}

// The two child entry points use the same wire format. Never downgrade a
// queued request to an immediate start when the connected server changes.
export function childLaunch(mode, supportsQueue) {
  if (mode === 'defer') return { start: false };
  if (mode === 'queued' && !supportsQueue) throw Error('当前服务暂不支持子任务排队，已保留草稿。');
  return supportsQueue ? { start: true, startMode: mode } : { start: true };
}

export function composerButtonLabel(recoveryAction, draft) {
  if (recoveryAction === 'check') return draft.trim() ? '补充并检查' : '先检查再继续';
  if (recoveryAction === 'choose') return '选择模型';
  if (recoveryAction === 'continue') return draft.trim() ? '发送并继续' : '继续任务';
  return '发送';
}

export function composerState(session, task, requests = [], now = Date.now(), canSteer = false) {
  const disabled = (hint) => ({ disabled: true, hint });
  const enabled = (hint) => ({ disabled: false, hint });
  if (task?.state === 'cancelled') return disabled('任务已取消，可查看历史或基于此记录续建。');
  if (session.status === 'closed') return disabled('取消归档后可重新打开会话。');
  if (session.status === 'detached') return disabled('终端接管中，请先交回会话。');
  const recovery = taskRecoveryState(session, task);
  if (
    (task?.state === 'paused' ||
      (session.stopped &&
        task &&
        task.executionMode !== 'interactive' &&
        !['blocked', 'completed', 'cancelled'].includes(task.state))) &&
    !['model', 'reconcile'].includes(recovery.action)
  )
    return disabled('任务已暂停，请先继续任务。');
  if (session.pendingInitialTask !== undefined) return disabled('请先确认并开始首条要求。');
  if (
    requests.some(
      (r) => r.sessionId === session.id && (!Number.isFinite(r.expiresAt) || r.expiresAt > now),
    )
  )
    return disabled('请在卡片上审批或回答问题，草稿会保留。');
  if (session.status === 'waiting') return disabled('正在核对交互结果，草稿会保留。');
  if (session.operation) return disabled('正在整理上下文，完成后可发送。');
  const busy = session.status === 'running';
  if (busy && canSteer)
    return enabled(
      !task || task.executionMode === 'interactive'
        ? 'Enter 追加到当前轮，Shift + Enter 换行'
        : 'Enter 追加到当前轮，Tab 排队，Shift + Enter 换行',
    );
  if (busy && (!task || task.executionMode === 'interactive'))
    return disabled('当前轮结束后可发送，草稿会保留。');
  if (recovery.action === 'reconcile')
    return { ...enabled(recovery.text), recoveryAction: 'check' };
  if (recovery.action === 'model')
    return { ...enabled(recovery.text), recoveryAction: recovery.model ? 'continue' : 'choose' };
  if (task?.state === 'blocked') return enabled('发送仅补充故障说明，恢复执行请使用上方操作。');
  if (awaitingUserReview(task)) return enabled('发送将退出当前版本验收，保留报告并继续原任务。');
  if (task?.state === 'review') return enabled('发送会撤回本次子任务交付，继续原任务。');
  if (completedTaskActions(session, task))
    return enabled('发送将重新打开原任务，保留原报告，新交付需重新验收。');
  return enabled(busy ? '正在执行，发送后会排队。' : '');
}

export function taskAcceptanceText(task) {
  if (task?.goalState === 'completed' || task?.state === 'completed') return '';
  const status = task?.acceptance;
  if (status)
    return (
      {
        waiting_report: '等待交付报告与子任务结束',
        waiting_parent: '等待主任务接续',
        queued: '已交付，主 Agent 验收已排队',
        running: '主 Agent 验收中',
        passed: '已通过独立验收',
        rework: '正在按验收反馈返工',
        stale: '产物变化，正在重新核对',
        blocked: status.retryable ? '正在接续验收' : '验收受阻',
      }[status.state] || ''
    );
  return task?.advancement?.state === 'blocked'
    ? '主任务需要核对后续计划'
    : task?.advancement?.state === 'queued'
      ? '已验收，继续主任务已排队'
      : '';
}
export function acceptanceNeedsUser(task) {
  return (
    task?.advancement?.state === 'blocked' ||
    (task?.acceptance?.state === 'blocked' && task.acceptance.retryable === false)
  );
}

export function taskRecoveryState(session, task) {
  const stopped = !!session?.stopped && !['completed', 'cancelled'].includes(task?.state);
  const needed =
    !!task &&
    task.executionMode !== 'interactive' &&
    (['blocked', 'paused'].includes(task.state) || stopped);
  const canResume =
    needed &&
    !!session &&
    !session.operation &&
    !['running', 'waiting', 'closed', 'detached'].includes(session.status);
  let text = '';
  let action = 'resume';
  if (needed) {
    text =
      task.state === 'paused'
        ? '任务已暂停。点击“继续任务”恢复此任务。'
        : task.state !== 'blocked'
          ? '任务已手动停止。点击“继续任务”恢复此任务。'
          : session?.status === 'interrupted'
            ? '上轮已中断。点击“继续任务”开启新轮，先核对已有进度；保留的未执行补充会进入原任务。'
            : '上轮未完成。核对执行记录后，可点击“继续任务”继续此任务。';
    if (session?.status === 'closed')
      text = '取消归档会重新打开会话。需要继续执行时，再点击“继续任务”。';
    if (session?.status === 'detached') text = '请先从原生终端交回会话，再点击“继续任务”。';
    const failure = task.failure;
    if (failure && canResume) {
      if (failure.kind === 'model') {
        const model = session.settings?.model;
        const selected =
          model &&
          !session.modelFallback &&
          (failure.code === 'inherited_model_variant' ||
            (failure.settingsRevision === undefined
              ? model !== failure.model
              : session.settingsRevision > failure.settingsRevision));
        if (!selected)
          return {
            needed,
            canResume,
            action: 'model',
            text:
              failure.code === 'unsupported_model_variant'
                ? `${failure.model || '当前模型'} 不支持当前档位，请在下方调整思考深度或更换模型。`
                : `上轮使用的 ${failure.model || '原生默认模型'} 不可用，请在下方更换模型。`,
          };
        if (failure.effects !== 'unknown')
          return {
            needed,
            canResume,
            action: 'model',
            model,
            text:
              failure.code === 'inherited_model_variant'
                ? `上轮因档位不兼容未发送。将使用 ${model} 的当前设置继续。`
                : `已选择 ${model}，可以继续原任务。`,
          };
      }
      action =
        failure.kind === 'auth'
          ? 'diagnose'
          : failure.effects === 'unknown'
            ? 'reconcile'
            : failure.kind === 'transient'
              ? 'retry'
              : 'resume';
      text =
        action === 'reconcile'
          ? '上轮结果未确认。将先检查进度，无法确认的操作会先询问你。'
          : action === 'diagnose'
            ? '登录或授权存在问题，请先诊断并处理所缺配置。'
            : failure.message || text;
    }
  }
  return { needed, canResume, text, action };
}

// Recovery uses the identity the user actually reviewed. Fetching a
// fresh model catalog here could silently switch to a newer failure.
export function recoveryTarget(session, task) {
  if (
    !task.failure?.id ||
    !session.currentStageId ||
    task.failure.stageId !== session.currentStageId
  )
    return { error: '执行阶段已变化，请刷新后核对最新记录。' };
  return {
    failure: task.failure,
    expectedStageId: session.currentStageId,
    expectedRevision: session.settingsRevision ?? 0,
  };
}

export function reconciliationTarget(session, task, input) {
  const note = input.trim();
  const instruction =
    '请先检查执行记录和现有结果，只继续确认未完成的步骤。如果无法判断操作是否已生效，请先问我，不要重复执行。';
  const text = note ? `${instruction}\n补充说明：${note}` : instruction;
  if (text.length > 16000) return { error: '补充说明过长，请精简后再继续。' };
  return { ...recoveryTarget(session, task), text };
}

export function taskEventText(event) {
  return event.type === 'error' && event.text === '服务正在关闭'
    ? '该轮因服务重启中断。请根据当前任务状态明确继续。'
    : event.text;
}

export function createRecoveryEvidenceDrafts() {
  const drafts = new Map();
  let current;
  const key = (sessionId, failureId) => JSON.stringify([sessionId, failureId]);
  return {
    matches(sessionId, failureId) {
      return current === key(sessionId, failureId);
    },
    select(sessionId, failureId) {
      current = key(sessionId, failureId);
      return drafts.get(current) || '';
    },
    save(text) {
      if (current) drafts.set(current, text);
    },
  };
}

export function setupCreation({
  api,
  current,
  selectSession,
  refresh,
  platforms,
  sessionDisplayTitle,
  taskCreationKey,
  showError,
  sourceLabel,
  revealSelected,
}) {
  const dialog = $('work-create'),
    form = $('work-form'),
    dir = $('work-dir'),
    agent = $('work-agent'),
    source = $('work-source'),
    pin = $('work-pin'),
    model = $('work-model'),
    effort = $('work-effort'),
    goal = $('work-goal'),
    title = $('work-name'),
    load = $('work-load'),
    message = $('work-model-info'),
    error = $('work-error');
  const presets = form.querySelectorAll('[data-preset]');
  const fields = [...form.querySelectorAll('input, select, button, textarea')];
  let parent,
    inline,
    key,
    models = [],
    generation = 0,
    saving = false;
  const template = $('work-create-template'),
    templateName = $('work-template-name'),
    templateStatus = $('work-template-status'),
    instructions = $('work-create-instructions'),
    criteria = $('work-criteria'),
    policy = $('work-policy'),
    boundary = $('work-boundary');
  const options = (labels) => Object.entries(labels).map(([key, label]) => new Option(label, key));
  policy.replaceChildren(new Option('服务默认', ''), ...options(presetLabels));
  boundary.replaceChildren(...options(boundaryLabels));
  policy.onchange = () => {
    boundary.disabled = !policy.value || policy.value === 'inherit';
    if (boundary.disabled) boundary.value = 'inherit';
  };
  let templates = [],
    templateBusy = false;
  function templateButtons() {
    template.disabled = $('work-template-save').disabled = saving || templateBusy;
    $('work-template-update').disabled = $('work-template-delete').disabled =
      saving || templateBusy || !template.value;
  }
  function renderTemplates(id = '') {
    template.replaceChildren(
      new Option('选择模板…', ''),
      ...templates.map((t) => new Option(t.name, t.id)),
    );
    template.value = id;
    templateButtons();
  }
  function creationOptions() {
    const selected = models.find((m) => m.id === model.value);
    return {
      agent: agent.value,
      workspace: dir.value.trim(),
      instructions: instructions.value || undefined,
      criteria: criteria.value.trim() || undefined,
      executionPolicy: policy.value
        ? { version: 1, preset: policy.value, boundary: boundary.value }
        : undefined,
      settings: selected
        ? {
            model: selected.id,
            provider: selected.provider,
            ...(effort.hidden ? {} : { effort: effort.value }),
          }
        : undefined,
    };
  }
  async function manageTemplates(method) {
    if (saving || templateBusy) return;
    const id = template.value;
    const name = templateName.value.trim();
    if (['POST', 'PUT'].includes(method)) {
      if (!name) {
        templateStatus.textContent = '请填写模板名称。';
        templateName.focus();
        return;
      }
      if (load.disabled && !load.hidden) {
        templateStatus.textContent = '请等模型列表加载完成。';
        return;
      }
      if (criteria.value.trim().length > 2000) {
        templateStatus.textContent = '模板验收条件最多 2000 字符。';
        return;
      }
    }
    if (
      method === 'DELETE' &&
      !(await confirmAction('删除模板', templates.find((t) => t.id === id)?.name))
    )
      return;
    const requestKey = key;
    templateBusy = true;
    templateButtons();
    try {
      const item = ['PUT', 'DELETE'].includes(method);
      const payload = ['POST', 'PUT'].includes(method) ? { name, ...creationOptions() } : undefined;
      const result = await api(
        '/task-templates' + (item ? '/' + id : ''),
        payload,
        undefined,
        method,
      );
      if (requestKey !== key) return;
      if (method === 'GET') templates = result.templates;
      else {
        if (item) templates = templates.filter((t) => t.id !== id);
        if (result.template) templates.unshift(result.template);
        templateName.value = result.template?.name || '';
        templateStatus.textContent = result.template ? '模板已保存。' : '模板已删除。';
      }
      renderTemplates(result.template?.id);
    } catch (e) {
      if (requestKey === key) templateStatus.textContent = e.message;
    } finally {
      if (requestKey === key) {
        templateBusy = false;
        if (!saving) templateButtons();
      }
    }
  }
  $('work-template-save').onclick = () => manageTemplates('POST');
  $('work-template-update').onclick = () => manageTemplates('PUT');
  $('work-template-delete').onclick = () => manageTemplates('DELETE');
  template.onchange = () => {
    templateButtons();
    templateStatus.textContent = '';
    const t = templates.find((t) => t.id === template.value);
    templateName.value = t?.name || '';
    if (!t) return;
    if (t.workspace) dir.value = t.workspace;
    if (t.agent) agent.value = t.agent;
    instructions.value = t.instructions ?? '';
    criteria.value = t.criteria ?? '';
    policy.value = t.executionPolicy?.preset ?? '';
    boundary.value = t.executionPolicy?.boundary ?? 'inherit';
    policy.onchange();
    $('work-extra').open = !!(t.criteria || t.executionPolicy);
    resetModels();
    pinState();
    warn();
    if (t.settings) void catalog(null, t.settings);
  };
  function origin() {
    return current().sessions.find((s) => s.id === source.value);
  }
  function direct(s) {
    return (
      s?.channelContext?.conversationType === 'direct' &&
      s.route.platform !== 'local' &&
      s.status !== 'closed'
    );
  }
  function pinState() {
    const s = origin(),
      discover = source.value.startsWith('discover:');
    const label = $('work-pin-label');
    label.hidden = !!parent || (!direct(s) && !discover);
    label.lastChild.textContent = discover
      ? ' 将此目录新任务默认设为允许该私聊查找'
      : ' 将此私聊设为本机常用入口';
    pin.checked = discover
      ? read('discover-' + dir.value.trim()) === source.value.slice(9)
      : direct(s) && read('source') === s.id;
  }
  function personalEntries(dir) {
    const c = current().continuity;
    const workspace = c?.workspaces?.[dir] || dir;
    return (c?.links || []).filter((l) => l.personal?.workspace === workspace);
  }
  function warn() {
    const s = origin(),
      workspace = dir.value.trim();
    const busy = hasWorkspaceWriter(current(), workspace);
    const owners = personalEntries(workspace);
    if (!parent)
      source.options[0].textContent = owners.length ? '本人可在私聊接续' : '仅工作台 · 可单独授权';
    const text = parent
      ? '子任务沿用父任务的接续范围，跨目录不会自动开放。'
      : source.value === 'private'
        ? '当前任务及其下级仅在工作台可见，无法通过机器人接续。'
        : !source.value && owners.length
          ? '本人私聊 · ' +
            owners.map((l) => chatLabel(l, current().channels, platforms)).join('、') +
            '。在私聊接手前不会推送消息。'
          : source.value.startsWith('discover:')
            ? '本人可在已验证的私聊中查找本分支，确认接手后可补充、拆分和回传。不会立即发送消息。'
            : !s
              ? '仅工作台可见。选择聊天入口后，可在对应聊天中继续任务。'
              : direct(s)
                ? '将关联所选私聊。'
                : '标题、目标和目录可能发送到群聊，请确认可见范围。';
    const visibility = $('work-visibility');
    visibility.textContent = text;
    if (busy && !$('work-worktree').checked) {
      const warning = document.createElement('strong');
      warning.textContent =
        '此目录或重叠目录有任务写入。建议勾选「使用独立 Git Worktree 隔离改动」避免文件冲突。';
      visibility.append(warning);
    }
  }
  function clearPreset() {
    for (const b of presets) b.setAttribute('aria-pressed', 'false');
  }
  function resetModels() {
    generation++;
    models = [];
    effort.hidden = model.hidden = true;
    effort.replaceChildren();
    model.replaceChildren();
    load.hidden = false;
    load.disabled = false;
    load.textContent = '选择模型 ▾';
    message.textContent = '默认沿用执行者的原生配置。';
    clearPreset();
  }
  function changeOrigin() {
    const s = origin();
    if (!parent && s && !source.value.startsWith('discover:'))
      dir.value = s?.workspace || current().defaultWorkspace;
    pinState();
    resetModels();
    warn();
  }
  function updateEfforts(value) {
    const m = models.find((m) => m.id === model.value);
    const options = m?.efforts || [];
    effort.replaceChildren(
      ...options.map((e) => new Option('思考 · ' + (effortNames[e.id] || e.label || e.id), e.id)),
    );
    effort.hidden = !options.length;
    effort.value =
      [value, m?.defaultEffort, options[0]?.id].find((id) => options.some((e) => e.id === id)) ||
      '';
  }
  async function catalog(preset, previous) {
    const request = ++generation;
    const workspace = dir.value.trim();
    if (!workspace) {
      dir.reportValidity();
      return;
    }
    const initiator = agent.value;
    load.disabled = true;
    message.textContent = '正在读取可用模型…';
    try {
      const result = await api('/task-nodes/models', { agent: initiator, workspace });
      if (request !== generation || !dialog.open) return;
      models = result.models;
      model.replaceChildren(
        new Option('原生配置', ''),
        ...models.map((m) => new Option(m.label + (m.provider ? ' · ' + m.provider : ''), m.id)),
      );
      model.hidden = false;
      load.hidden = true;
      const last =
        previous &&
        models.find(
          (m) =>
            m.id === previous.model &&
            (previous.provider === undefined || m.provider === previous.provider),
        );
      if (last) model.value = last.id;
      updateEfforts(last ? previous.effort : undefined);
      message.textContent =
        previous && !last ? '此前的模型不可用，已恢复原生配置。' : '仅影响这项任务，发送前可调整。';
      if (preset) applyPreset(preset);
    } catch (e) {
      if (request !== generation) return;
      message.textContent = e.message;
      load.textContent = '重试读取模型';
    } finally {
      if (request === generation) load.disabled = false;
    }
  }
  function applyPreset(type) {
    const quick = type === 'quick';
    const levels = quick ? ['low', 'minimal', 'medium'] : ['high', 'xhigh', 'max', 'medium'];
    const selected = models.find((m) => m.id === model.value);
    const m =
      selected || models.find((m) => m.efforts.some((e) => levels.includes(e.id))) || models[0];
    model.value = m.id;
    updateEfforts(levels.find((level) => m.efforts.some((e) => e.id === level)));
    for (const b of presets) b.setAttribute('aria-pressed', String(b.dataset.preset === type));
    message.textContent =
      (type === 'review' ? '另起独立会话，请在目标中写明评审范围。' : '') +
      (effort.hidden ? '此模型没有可选思考档位。' : '将使用上面显示的模型和思考档位。');
  }
  for (const b of presets)
    b.onclick = () => {
      const type = b.dataset.preset;
      if (type === 'review') {
        const other = current().agentCatalog.find(
          (a) => a.id !== (parent?.agent || current().defaultAgent),
        );
        if (other && agent.value !== other.id) {
          agent.value = other.id;
          resetModels();
        }
      }
      if (!models.length) void catalog(type);
      else applyPreset(type);
    };
  load.onclick = () => void catalog();
  model.onchange = () => {
    clearPreset();
    updateEfforts();
  };
  effort.onchange = clearPreset;
  $('work-worktree').onchange = warn;
  dir.oninput = () => {
    if (!parent && (!source.value || source.value.startsWith('discover:'))) {
      const key = read('discover-' + dir.value.trim());
      source.value =
        key && current().continuity?.links.some((l) => l.id === key) ? 'discover:' + key : '';
      pinState();
    }
    resetModels();
    warn();
  };
  agent.onchange = resetModels;
  source.onchange = changeOrigin;
  goal.onkeydown = (e) => {
    if (e.key !== 'Enter' || e.isComposing || e.shiftKey || e.repeat) return;
    e.preventDefault();
    if (!saving) form.requestSubmit(e.ctrlKey || e.metaKey ? $('work-next') : $('work-start'));
  };
  dialog.oncancel = (e) => {
    if (saving) e.preventDefault();
  };
  $('work-cancel').onclick = () => dialog.close();
  function create(target, preferredAgent, { previous, childDraft, continuation } = {}) {
    if (dialog.open) return;
    const state = current();
    parent = target;
    inline = childDraft;
    try {
      key = inline?.key ?? taskCreationKey();
    } catch (e) {
      showError(e);
      return;
    }
    form.reset();
    $('work-worktree').checked = false;
    templateBusy = false;
    templates = [];
    renderTemplates();
    templateStatus.textContent = '';
    policy.onchange();
    void manageTemplates('GET');
    goal.value = continuation?.objective || inline?.text || '';
    if (continuation) title.value = continuation.title;
    const pinned = state.sessions.find((s) => s.id === read('source') && direct(s));
    $('work-create-title').textContent = parent ? '新增子任务' : '新建任务';
    $('work-context').textContent = parent
      ? '直接父任务 · ' + parent.title
      : '每个任务拥有独立会话，可在网页和原聊天中继续。';
    agent.replaceChildren(...state.agentCatalog.map((a) => new Option(a.name, a.id)));
    agent.value = preferredAgent || parent?.agent || state.defaultAgent;
    $('work-dirs').replaceChildren(
      ...[
        ...new Set([
          state.defaultWorkspace,
          ...state.workspaces,
          ...state.sessions.map((s) => s.workspace),
        ]),
      ].map((v) => new Option(v, v)),
    );
    function entry(s) {
      const bot = state.channels.find((c) => c.id === s.route.account);
      const type = direct(s)
        ? '私聊'
        : s.channelContext?.conversationType === 'group'
          ? '群聊'
          : '聊天';
      return new Option(
        [
          platforms[s.route.platform],
          bot?.displayName,
          type,
          sessionDisplayTitle(s),
          '聊天尾号 ' + s.route.conversation.slice(-6),
        ]
          .filter(Boolean)
          .join(' · '),
        s.id,
      );
    }
    source.disabled = !!parent;
    if (parent)
      source.replaceChildren(
        new Option([sourceLabel(parent), parent.title].join(' · '), parent.session?.id || ''),
      );
    else {
      source.replaceChildren(
        new Option('仅工作台 · 可单独授权', ''),
        new Option('仅工作台 · 禁止聊天接续', 'private'),
        ...(state.continuity?.links || []).map(
          (l) =>
            new Option(
              '允许私聊查找 · ' + chatLabel(l, state.channels, platforms),
              'discover:' + l.id,
            ),
        ),
        ...state.sessions
          .filter((s) => s.route.platform !== 'local' && s.status !== 'closed')
          .map(entry),
      );
      const preferred = read('discover-' + (previous?.workspace || state.defaultWorkspace));
      source.value =
        preferred && state.continuity?.links.some((l) => l.id === preferred)
          ? 'discover:' + preferred
          : pinned?.id || '';
    }
    if (continuation && !parent) source.value = '';
    changeOrigin();
    dir.value =
      continuation?.workspace ||
      previous?.workspace ||
      parent?.record.workspace ||
      parent?.session?.workspace ||
      dir.value ||
      state.defaultWorkspace;
    pinState();
    warn();
    title.placeholder = '留空时根据任务目标自动生成';
    $('work-extra').open = false;
    $('work-next').hidden = !!parent;
    $('work-queue').hidden = !parent || !state.childStartMode;
    $('work-start').textContent = parent ? '并行执行 ↗' : '创建并发送 ↗';
    $('work-start').title = parent ? '有空闲名额就启动，无需等其他子任务结束' : '';
    error.textContent = '';
    dialog.showModal();
    goal.focus();
    if (continuation) goal.setSelectionRange(goal.value.length, goal.value.length);
    if (previous?.settings) void catalog(null, previous.settings);
  }
  form.onsubmit = async (e) => {
    e.preventDefault();
    if (saving) return;
    const start = e.submitter?.value !== 'defer',
      next = e.submitter?.value === 'next' && !parent;
    error.textContent = '';
    if (!load.hidden && load.disabled) {
      error.textContent = '正在读取可用模型，请稍候。';
      return;
    }
    if (start && !goal.value.trim()) {
      error.textContent = '请先填写任务目标。';
      goal.focus();
      return;
    }
    const name = title.value.trim();
    if (!name && !goal.value.trim()) {
      error.textContent = '请填写任务标题或目标。';
      $('work-extra').open = true;
      title.focus();
      return;
    }
    const input = {
      key,
      title: name || undefined,
      objective: goal.value,
      ...creationOptions(),
      workspaceMode: $('work-worktree').checked ? 'worktree' : 'shared',
      ...(parent
        ? childLaunch(
            e.submitter?.value === 'queued' ? 'queued' : start ? 'parallel' : 'defer',
            !$('work-queue').hidden,
          )
        : { start }),
      sourceSessionId:
        parent || source.value === 'private' || source.value.startsWith('discover:')
          ? undefined
          : source.value || undefined,
      chatAccess: parent
        ? undefined
        : source.value === 'private'
          ? 'private'
          : !source.value
            ? personalEntries(dir.value.trim()).length
              ? 'personal'
              : 'manual'
            : undefined,
      discoverLink:
        !parent && source.value.startsWith('discover:') ? source.value.slice(9) : undefined,
    };
    if (
      !parent &&
      source.value &&
      source.value !== 'private' &&
      !source.value.startsWith('discover:') &&
      (!origin() || origin().status === 'closed')
    ) {
      error.textContent = '所选聊天入口已不可用，请重新选择。';
      return;
    }
    if (
      input.executionPolicy &&
      !(await confirmAction(
        '确认执行策略',
        presetLabels[policy.value] +
          ' · ' +
          boundaryLabels[boundary.value] +
          '\n' +
          input.workspace,
      ))
    )
      return;
    const disabled = fields.map((f) => f.disabled);
    saving = true;
    fields.forEach((f) => (f.disabled = true));
    try {
      const created = await api(
        parent ? '/task-nodes/' + parent.key + '/children' : '/task-nodes',
        input,
      );
      if (!parent && input.discoverLink)
        save('discover-' + input.workspace, pin.checked ? input.discoverLink : '');
      if (!parent && direct(origin())) {
        if (pin.checked) save('source', source.value);
        else if (source.value === read('source')) save('source', '');
      }
      dialog.close();
      if (inline) {
        inline.created(created);
        await refresh();
        return;
      }
      await refresh();
      selectSession(created.sessionId, created.taskId, {
        tab: created.sessionId ? 'conversation' : 'structure',
        focus: parent?.key || created.key,
      });
      revealSelected();
      if (!next) $('prompt').focus();
    } catch (e) {
      error.textContent = e.message;
      return;
    } finally {
      fields.forEach((f, i) => (f.disabled = disabled[i]));
      saving = false;
      templateButtons();
    }
    if (next) create(undefined, input.agent, { previous: input });
  };
  return create;
}
