import { createFileLookup, createOptions, insertMention } from './composer-enhancements.js';
import { shortId } from './task-structure.js';

function score(query, fields) {
  let best = 0;
  for (const field of fields) {
    if (!field) continue;
    const value = field.toLowerCase();
    if (value === query) return 4;
    if (value.startsWith(query)) best = 3;
    else if (value.includes(query)) best = Math.max(best, 2);
  }
  return best;
}

function fileScore(file, query) {
  const q = query.replace(/^@/, '').replace(/^\.\//, '');
  const direct = score(q, [file.path, file.name || file.path.split('/').at(-1)]);
  if (direct) return direct;
  // Preserve the server's fuzzy subsequence matches and their relative order.
  const path = file.path.toLowerCase();
  let offset = 0;
  for (const char of q) {
    const match = path.indexOf(char, offset);
    if (match < 0) return 0;
    offset = match + char.length;
  }
  return 1;
}

export function rankPaletteItems({ query = '', commands = [], tasks = [], files = [] }) {
  const input = query.trim().toLowerCase();
  const onlyCommands = input.startsWith('>');
  const q = onlyCommands ? input.slice(1).trimStart() : input;
  const items = [];
  for (const command of commands) {
    const rank = score(q, [command.id, command.label, command.keywords].flat());
    if (rank) items.push({ kind: 'command', ...command, rank });
  }
  if (!onlyCommands) {
    for (const task of tasks) {
      const id = task.taskId || task.id;
      const fields = [id, task.sessionId]
        .filter(Boolean)
        .flatMap((value) => [value, '#' + value, '#' + shortId(value)]);
      const rank = score(q, [...fields, task.title, task.agent, task.workspace]);
      if (rank)
        items.push({
          kind: 'task',
          task,
          id,
          rank,
          label: task.title || id,
          detail: ['#' + shortId(id), task.agent, task.workspace].filter(Boolean).join(' · '),
        });
    }
    for (const file of files) {
      const rank = fileScore(file, q);
      if (rank) items.push({ kind: 'file', file, rank, label: file.path, detail: '插入 @文件' });
    }
  }
  return items.sort((a, b) => b.rank - a.rank);
}

export function createCommandPalette({
  api,
  daily,
  getSelected,
  getTasks,
  select,
  showView,
  openInbox,
}) {
  const $ = (id) => document.getElementById(id);
  const dialog = /** @type {HTMLDialogElement} */ ($('command-palette')),
    input = /** @type {HTMLInputElement} */ ($('command-palette-input')),
    list = $('command-palette-list');
  const shortcuts = /** @type {HTMLDialogElement} */ ($('shortcuts-dialog'));
  const lookup = createFileLookup(api);
  $('shortcuts-close').onclick = () => shortcuts.close();
  function commands() {
    /** @type {{id: string, label: string, detail?: string, run: () => void}[]} */
    const items = [
      { id: 'new', label: '新建任务', detail: '⌥N', run: () => $('new').click() },
      {
        id: 'diff',
        label: '打开 / 关闭 Git 改动 Diff',
        detail: '⌘D',
        run: () => $('work-diff-toggle').click(),
      },
      { id: 'inbox', label: '打开待处理中心', detail: '⌘.', run: openInbox },
      { id: 'shortcuts', label: '快捷键一览', detail: '?', run: () => shortcuts.showModal() },
    ];
    if (daily)
      items.push({
        id: 'split',
        label: '开启 / 关闭双栏分屏盯盘',
        detail: 'Alt+S',
        run: () => $('work-split-watch').click(),
      });
    if (getSelected()) {
      items.push({
        id: 'scripts',
        label: '打开工作区快捷脚本',
        run: () => $('project-scripts-open').click(),
      });
      items.push({
        id: 'plan',
        label: '切换规划 / 执行模式',
        run: () => $('composer-plan-toggle').click(),
      });
    }
    for (const [id, label] of [
      ['analytics', 'Token 消耗分析'],
      ['tasks', '切换到任务工作台'],
      ['overview', '切换到 Activity'],
      ['agents', '切换到 Agents'],
      ['bots', '切换到 Bots'],
    ])
      items.push({ id, label, run: () => showView(id) });
    return items;
  }
  let sessionId;
  const options = createOptions(input, list, (item) => {
    dialog.close();
    if (item.kind === 'command') item.run();
    if (item.kind === 'task')
      select(item.task.sessionId, item.task.taskId, {
        tab: item.task.sessionId ? 'conversation' : 'structure',
      });
    if (item.kind === 'file' && sessionId === getSelected()) {
      if ($('workspace').hidden) select(sessionId, undefined, { tab: 'conversation' });
      insertMention($('prompt'), item.file.path);
    }
  });
  function update() {
    lookup.cancel();
    const query = input.value.trim();
    sessionId = getSelected();
    function render(files) {
      const items = rankPaletteItems({ query, commands: commands(), tasks: getTasks(), files });
      options.render(items.slice(0, 100), files !== undefined);
      if (!items.length) list.textContent = '没有匹配结果';
    }
    render();
    if (query && sessionId && !query.startsWith('>') && !query.startsWith('#'))
      lookup.search(sessionId, query, render, () => {
        if (!list.children.length) list.textContent = '工作区文件暂时无法检索';
      });
  }
  function open() {
    if (document.querySelector('dialog[open]')) return;
    input.value = '';
    dialog.showModal();
    update();
    input.focus();
  }
  dialog.onclose = () => lookup.cancel();
  input.oninput = update;
  input.onkeydown = (event) => {
    if (event.key === 'Escape' && !event.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      dialog.close();
    } else options.navigate(event);
  };
  const shortcut = /** @type {HTMLElement} */ (document.querySelector('.work-lookup kbd'));
  shortcut.title = '打开命令面板';
  shortcut.onclick = (event) => {
    event.preventDefault();
    open();
  };
  document.addEventListener('keydown', (event) => {
    if (
      event.isComposing ||
      event.keyCode === 229 ||
      event.defaultPrevented ||
      event.repeat ||
      document.querySelector('dialog[open]')
    )
      return;
    if (
      (event.metaKey || event.ctrlKey) &&
      !event.altKey &&
      !event.shiftKey &&
      (event.code === 'KeyK' || event.key.toLowerCase() === 'k')
    ) {
      event.preventDefault();
      open();
    } else if (event.altKey && !event.metaKey && !event.ctrlKey && event.code === 'KeyN') {
      event.preventDefault();
      $('new').click();
    } else if (
      event.key === '?' &&
      !event.ctrlKey &&
      !event.metaKey &&
      !event.altKey &&
      !(
        /** @type {Element} */ (event.target).closest?.(
          'input, textarea, select, [contenteditable]',
        )
      )
    ) {
      event.preventDefault();
      shortcuts.showModal();
    }
  });
}
