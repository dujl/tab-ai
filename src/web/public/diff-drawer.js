import { copyWithFeedback } from './task-structure.js';

// Git quotes unusual names, including UTF-8 bytes written as octal escapes.
function gitPath(value) {
  if (!value) return '';
  if (value.startsWith('"')) {
    const decoded = value.replace(/(?:\\[0-3][0-7]{2})+/g, (bytes) =>
      new TextDecoder().decode(Uint8Array.from(bytes.split('\\').slice(1), (n) => parseInt(n, 8))),
    );
    try {
      value = JSON.parse(decoded);
    } catch {
      return value;
    }
  }
  return value === '/dev/null' ? '' : value.replace(/^[ab]\//, '');
}

export function parseUnifiedDiffFiles(diffText) {
  if (!diffText) return [];
  const headers = [...diffText.matchAll(/^diff --git .+$/gm)];
  // Keep each complete patch verbatim for copying, including line endings.
  return (headers.length ? headers : [null]).map((match, i) => {
    const header = match?.[0] ?? '';
    const body = diffText.slice(i ? match.index : 0, headers[i + 1]?.index);
    const meta = body.split(/^@@/m, 1)[0];
    const target = /^\+\+\+ ([^\t\r\n]+)/m.exec(meta)?.[1];
    const source = /^--- ([^\t\r\n]+)/m.exec(meta)?.[1];
    const path = gitPath(target) || gitPath(/ ("?b\/.*)$/.exec(header)?.[1]) || gitPath(source);
    let additions = 0,
      deletions = 0,
      inHunk = false;
    for (const line of body.split('\n')) {
      if (line.startsWith('@@')) inHunk = true;
      if (!inHunk && /^(?:\+\+\+|---)(?:\s|$)/.test(line)) continue;
      if (line.startsWith('+')) additions++;
      if (line.startsWith('-')) deletions++;
    }
    return { path, header, body, additions, deletions };
  });
}

export function filterDiffSections(sections, { filePath = '', query = '' } = {}) {
  const term = query.toLowerCase();
  return sections.filter(
    ({ path, body }) =>
      (!filePath || path === filePath) &&
      (!term || path.toLowerCase().includes(term) || body.toLowerCase().includes(term)),
  );
}

export function selectableCommitPaths(files) {
  return files.filter((file) => !file.sensitive).map((file) => file.path);
}

export function formatCheckpointOption(cp) {
  const time = new Date(cp.at).toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false,
  });
  return `轮次 #${cp.runId.slice(0, 8)} · ${cp.files.length} 文件 (+${cp.additions}/-${cp.deletions}) · ${time}`;
}

const chips = {
  added: 'A',
  modified: 'M',
  deleted: 'D',
  renamed: 'R',
  untracked: '?',
  conflicted: '!',
};
const protectedNote = '敏感文件受保护，不可展示或提交';

function element(tag, cls, text) {
  const el = document.createElement(tag);
  if (cls) el.className = cls;
  if (text !== undefined) el.textContent = text;
  return el;
}

// The diff endpoint omits protected rows. Preserve their status without using
// the status list as a source of additional committable paths.
function fileRows(result, summary) {
  const rows = new Map(result.files.map((file) => [file.path, file]));
  const omitted = new Set(result.sensitiveOmitted);
  for (const file of summary) {
    if (file.sensitive || omitted.has(file.path)) rows.set(file.path, { ...file, sensitive: true });
  }
  for (const path of omitted) {
    if (!rows.has(path)) rows.set(path, { path, sensitive: true });
  }
  return [...rows.values()];
}

export function createDiffDrawer({
  api,
  confirmAction,
  copyText,
  highlightCode,
  refreshState,
  getState,
  getSelectedSession,
  showError,
}) {
  const $ = (key) => document.getElementById('diff-' + key);
  const drawer = $('drawer'),
    toggle = /** @type {HTMLButtonElement} */ (document.getElementById('work-diff-toggle'));
  const scope = /** @type {HTMLSelectElement} */ ($('scope')),
    checkpoint = /** @type {HTMLSelectElement} */ ($('checkpoint-select')),
    search = /** @type {HTMLInputElement} */ ($('search'));
  const content = $('content'),
    feedback = $('status-msg'),
    copy = /** @type {HTMLButtonElement} */ ($('copy-patch'));
  const form = $('commit-form'),
    message = /** @type {HTMLInputElement} */ ($('commit-msg')),
    submit = /** @type {HTMLButtonElement} */ ($('commit-submit'));
  const revert = /** @type {HTMLButtonElement} */ ($('revert-btn')),
    remove = /** @type {HTMLButtonElement} */ ($('worktree-remove'));
  const refresh = /** @type {HTMLButtonElement} */ ($('refresh'));
  const checked = new Set();
  const cards = new WeakMap();
  let sessionId,
    workspace,
    running,
    controller,
    status,
    loading = false,
    writing = false;
  let sections = [],
    visible = [],
    paths = [],
    filePath = '';
  const selected = () => getState() && getSelectedSession();
  const active = (session) => session?.status === 'running' || !!session?.activeRun;
  const endpoint = (action) => '/sessions/' + encodeURIComponent(sessionId) + '/git/' + action;
  const inTurn = () => scope.value === 'turn';

  function actions() {
    const busy = loading || writing;
    const disabled = busy || running;
    const turn = inTurn();
    scope.disabled = checkpoint.disabled = refresh.disabled = writing;
    form.hidden = turn || !paths.length;
    message.disabled = disabled;
    submit.disabled = disabled || !message.value.trim() || !checked.size;
    revert.hidden = !status?.isGit || !turn || !checkpoint.value;
    revert.disabled = disabled || !paths.length;
    remove.hidden = !status?.worktree;
    remove.disabled = disabled;
    $('running').hidden = !running || (form.hidden && revert.hidden && remove.hidden);
    $('running').textContent = form.hidden
      ? '会话运行中，结束后可操作'
      : '会话运行中，结束后可提交';
  }

  function renderContent() {
    visible = filterDiffSections(sections, { filePath, query: search.value });
    copy.disabled = !visible.length;
    $('all').setAttribute('aria-pressed', String(!filePath));
    content.replaceChildren();
    for (const section of visible) {
      if (!cards.has(section)) {
        const card = element('section', 'diff-section');
        const pre = element('pre', 'diff-code');
        const code = element('code', 'language-diff');
        highlightCode(code, section.body, 'diff');
        pre.append(code);
        card.append(element('div', 'diff-filename', section.path || '补丁'), pre);
        cards.set(section, card);
      }
      content.append(cards.get(section));
    }
    if (!visible.length) content.textContent = search.value ? '没有匹配的改动' : '暂无可展示的改动';
    content.scrollTop = 0;
  }

  function selectPath(path) {
    filePath = path === filePath ? '' : path;
    for (const button of $('files').querySelectorAll('.diff-path'))
      button.setAttribute('aria-pressed', String(button.textContent === filePath));
    renderContent();
  }

  function renderFiles(files) {
    const byPath = new Map(sections.map((section) => [section.path, section]));
    paths = selectableCommitPaths(files);
    for (const file of files) {
      const { path, sensitive } = file;
      const row = element('div', 'diff-row');
      const box = element('input');
      box.type = 'checkbox';
      box.disabled = !!sensitive;
      box.setAttribute('aria-label', '选择 ' + path);
      box.onchange = () => {
        if (box.checked && !sensitive) checked.add(path);
        else checked.delete(path);
        actions();
      };
      const button = element('button', 'diff-path', path);
      button.disabled = !!sensitive;
      button.title = sensitive ? protectedNote : path;
      button.setAttribute('aria-pressed', 'false');
      button.onclick = () => selectPath(path);
      const chip = element('span', 'diff-chip', chips[file.status] || '?');
      row.append(box, chip, button);
      if (sensitive) {
        row.title = protectedNote;
        row.append(element('span', '', '🔒'));
      } else {
        const stats = byPath.get(path);
        row.append(
          element('span', 'diff-added', '+' + (file.additions ?? stats?.additions ?? 0)),
          element('span', 'diff-deleted', '-' + (file.deletions ?? stats?.deletions ?? 0)),
        );
      }
      $('files').append(row);
    }
  }

  function renderStatus() {
    const { worktree, branch, ahead, behind, files, checkpoints, isGit } = status;
    $('worktree-meta').hidden = !worktree;
    if (worktree)
      $('worktree-meta').querySelector('span').textContent = 'Worktree · ' + worktree.branch;
    $('controls').hidden = !isGit;
    if (!isGit) {
      scope.value = 'working';
      checkpoint.replaceChildren();
      $('branch').textContent = '当前工作目录不是 Git 仓库，暂无 Diff 与快照记录。';
      return;
    }
    $('branch').textContent = [
      branch || 'HEAD',
      ahead == null ? '' : `领先 ${ahead} · 落后 ${behind}`,
      `${files.length}${status.truncated ? '+' : ''} 个文件有改动`,
    ]
      .filter(Boolean)
      .join(' · ');
    const prior = checkpoint.value;
    checkpoint.replaceChildren(
      ...checkpoints.map((cp) => {
        const option = element('option', '', formatCheckpointOption(cp));
        option.value = cp.runId;
        return option;
      }),
    );
    if (checkpoints.some((cp) => cp.runId === prior)) checkpoint.value = prior;
    scope.options[1].disabled = !checkpoints.length;
    if (!checkpoints.length) scope.value = 'working';
    checkpoint.hidden = !inTurn();
  }

  function clearDiff() {
    paths = sections = visible = [];
    filePath = '';
    checked.clear();
    $('files').replaceChildren();
    $('notice').textContent = '';
    $('filter').hidden = true;
    content.replaceChildren();
  }

  async function load(refreshStatus = true, notice = '') {
    controller?.abort();
    controller = new AbortController();
    const { signal } = controller;
    loading = true;
    if (refreshStatus) {
      status = undefined;
      $('controls').hidden = $('worktree-meta').hidden = true;
      $('branch').textContent = '';
    }
    clearDiff();
    feedback.textContent = notice;
    content.textContent = '正在读取改动…';
    actions();
    try {
      if (refreshStatus) {
        const next = await api(endpoint('status'), undefined, signal);
        if (signal.aborted) return;
        status = next;
        renderStatus();
      }
      if (!status.isGit) {
        content.replaceChildren();
        return;
      }
      checkpoint.hidden = !inTurn();
      const cp = inTurn() && status.checkpoints.find((item) => item.runId === checkpoint.value);
      const query = cp ? 'scope=turn&runId=' + encodeURIComponent(cp.runId) : 'scope=working';
      const result = await api(endpoint('diff?' + query), undefined, signal);
      if (signal.aborted) return;
      const omitted = result.sensitiveOmitted.length;
      $('notice').textContent = [
        omitted ? `已自动隐藏 ${omitted} 个敏感文件的内容` : '',
        result.truncated ? '补丁已截断，仅显示和复制已加载的部分。' : '',
      ]
        .filter(Boolean)
        .join(' · ');
      sections = parseUnifiedDiffFiles(result.diff);
      renderFiles(fileRows(result, cp ? cp.files : status.files));
      $('filter').hidden = false;
      renderContent();
    } catch (error) {
      if (signal.aborted) return;
      content.textContent = error.message;
      showError(error);
    } finally {
      if (!signal.aborted) {
        loading = false;
        actions();
      }
    }
  }

  function close() {
    controller?.abort();
    sessionId = status = undefined;
    drawer.hidden = true;
    toggle.setAttribute('aria-pressed', 'false');
    clearDiff();
  }

  function sync() {
    const session = selected();
    toggle.disabled = !session;
    if (drawer.hidden) return;
    if (!session) return close();
    const finished = running && !active(session);
    running = active(session);
    if (session.id !== sessionId || session.workspace !== workspace) {
      sessionId = session.id;
      workspace = session.workspace;
      message.value = search.value = '';
      scope.value = 'working';
      checkpoint.replaceChildren();
      return load();
    }
    if (finished) return load();
    actions();
  }

  function open() {
    if (!selected()) return;
    drawer.hidden = false;
    toggle.setAttribute('aria-pressed', 'true');
    $('close').focus({ preventScroll: true });
    return sync();
  }

  async function write(action, input, success, confirmation) {
    const request = controller;
    const target = sessionId;
    const current = () =>
      !request.signal.aborted && selected()?.id === sessionId && !active(selected());
    if (writing || loading || !current()) return;
    writing = true;
    actions();
    try {
      if (confirmation && (!(await confirmAction(...confirmation)) || !current())) return;
      const result = await api(endpoint(action), input);
      if (!drawer.hidden && sessionId === target) {
        if (action === 'commit') message.value = '';
        await load(true, success(result));
      }
      await refreshState();
    } catch (error) {
      if (!request.signal.aborted) feedback.textContent = error.message;
      showError(error);
    } finally {
      writing = false;
      actions();
    }
  }

  form.onsubmit = (event) => {
    event.preventDefault();
    if (form.hidden || submit.disabled) return;
    return write(
      'commit',
      { message: message.value.trim(), paths: paths.filter((p) => checked.has(p)) },
      (res) => '已提交 ' + res.commit.slice(0, 7),
    );
  };
  revert.onclick = () => {
    if (revert.hidden || revert.disabled) return;
    const runId = checkpoint.value;
    const subset = paths.filter((p) => checked.has(p));
    const target = subset.length
      ? '仅将勾选的文件（' + subset.join('、') + '）'
      : '将本轮全部文件及工作区的其他改动';
    return write(
      'revert',
      { runId, ...(subset.length ? { paths: subset } : {}) },
      (res) => '已回滚，安全备份 ' + res.safetyRef,
      [
        '回滚此轮改动',
        `${target}恢复到轮次 #${runId.slice(0, 8)} 开始前，后续改动也会被覆盖。系统会先自动创建安全备份。`,
      ],
    );
  };
  remove.onclick = () => {
    if (remove.hidden || remove.disabled) return;
    const { dirty, worktree } = status;
    const warning = dirty ? '存在未提交改动，强制清理将丢失这些改动。' : '当前没有未提交改动。';
    return write('worktree/remove', { force: dirty }, () => '已清理独立 Worktree', [
      '清理独立 Worktree',
      `将删除分支 ${worktree.branch} 的工作树目录，保留分支。${warning}`,
    ]);
  };
  message.oninput = actions;
  search.oninput = renderContent;
  $('all').onclick = () => selectPath('');
  copy.onclick = () =>
    copyWithFeedback(copyText, visible.map((section) => section.body).join(''), copy, '复制补丁');
  refresh.onclick = () => load();
  scope.onchange = checkpoint.onchange = () => {
    search.value = '';
    return load(false);
  };
  $('close').onclick = () => {
    close();
    toggle.focus({ preventScroll: true });
  };
  const toggleDrawer = () => (drawer.hidden ? open() : close());
  toggle.onclick = toggleDrawer;
  document.addEventListener('keydown', (event) => {
    if (event.defaultPrevented || event.isComposing || document.querySelector('dialog[open]'))
      return;
    if (event.key === 'Escape' && !drawer.hidden) {
      event.preventDefault();
      $('close').click();
    } else if (
      (event.metaKey || event.ctrlKey) &&
      !event.altKey &&
      !event.shiftKey &&
      (event.code === 'KeyD' || event.key?.toLowerCase() === 'd') &&
      selected()
    ) {
      event.preventDefault();
      if (!event.repeat) toggleDrawer();
    }
  });
  return { open, close, sync };
}
