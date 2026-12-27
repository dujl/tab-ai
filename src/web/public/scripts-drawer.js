import { copyWithFeedback } from './task-structure.js';

const sources = [
  ['tab-ai', '自定义脚本 (.tab-ai/scripts.json)'],
  ['package.json', 'package.json 脚本'],
  ['makefile', 'Makefile 目标'],
];

export function groupProjectScripts(scripts) {
  return sources
    .map(([source, label]) => ({
      source,
      label,
      scripts: scripts.filter((script) => script.source === source),
    }))
    .filter((group) => group.scripts.length);
}

function formatOutput(result) {
  const lines = [
    `状态：${result.ok ? '成功' : '失败'} · 退出码：${result.exitCode ?? '—'} · 耗时：${result.durationMs} ms`,
  ];
  if (result.signal) lines.push('终止信号：' + result.signal);
  if (result.truncated) lines.push('警告：输出过长，已截断。');
  lines.push('', 'stdout', result.stdout, '', 'stderr', result.stderr);
  return lines.join('\n');
}

export function createScriptsDialog({ api, copyText, getSelectedSession, showError, refresh }) {
  const $ = (id) => document.getElementById('scripts-' + id);
  const dialog = /** @type {HTMLDialogElement} */ ($('dialog'));
  const opener = /** @type {HTMLButtonElement} */ (document.getElementById('project-scripts-open'));
  const rescan = /** @type {HTMLButtonElement} */ ($('refresh'));
  const status = $('status'),
    list = $('list'),
    wrap = $('output-wrap'),
    output = $('output'),
    copy = $('copy-output');
  let current;

  function matches(view) {
    const session = getSelectedSession();
    return !opener.disabled && session?.id === view.id && session.workspace === view.workspace;
  }

  function fail(view, error) {
    if (current !== view) return;
    status.textContent = error.message || String(error);
    showError(error);
  }

  async function run(view, script) {
    if (view !== current || !matches(view) || view.running) return;
    view.running = rescan.disabled = true;
    for (const button of view.buttons) button.disabled = true;
    wrap.hidden = true;
    status.textContent = '正在运行… ' + script.name;
    try {
      const result = await api(view.path + '/run', { scriptId: script.id });
      if (view === current) {
        status.textContent = result.ok ? '运行成功' : '运行失败';
        $('output-title').textContent = result.name + ' · 运行结果';
        output.textContent = formatOutput(result);
        output.scrollTop = 0;
        copy.textContent = '复制输出';
        wrap.hidden = false;
      }
      await refresh();
    } catch (error) {
      fail(view, error);
    } finally {
      view.running = false;
      if (view === current) {
        rescan.disabled = false;
        for (const button of view.buttons) button.disabled = false;
      }
    }
  }

  function renderRow(view, script) {
    const row = document.createElement('div');
    row.className = 'scripts-row';
    const details = document.createElement('div');
    const name = document.createElement('strong');
    name.textContent = script.name;
    const command = document.createElement('code');
    command.textContent = script.command.join(' ');
    details.append(name, command);
    if (script.description) {
      const description = document.createElement('small');
      description.textContent = script.description;
      details.append(description);
    }
    const button = document.createElement('button');
    button.type = 'button';
    button.textContent = '运行';
    button.setAttribute('aria-label', '运行 ' + script.name);
    button.onclick = () => run(view, script);
    view.buttons.push(button);
    row.append(details, button);
    return row;
  }

  async function scan() {
    const session = getSelectedSession();
    if (!session || opener.disabled) return;
    // Reopening a running script must not allow a second submission.
    if (current?.running && matches(current)) return;
    const { id, workspace } = session;
    const view = {
      id,
      workspace,
      path: '/sessions/' + encodeURIComponent(id) + '/scripts',
      buttons: [],
      running: false,
    };
    current = view;
    $('target').textContent = workspace;
    status.textContent = '正在扫描…';
    list.replaceChildren();
    wrap.hidden = rescan.disabled = true;
    output.textContent = '';
    try {
      const { scripts } = await api(view.path);
      if (view !== current || !matches(view)) return;
      const groups = groupProjectScripts(scripts);
      status.textContent = groups.length
        ? '脚本将在本机执行，请先核对目录和命令。'
        : '当前工作目录未发现 .tab-ai/scripts.json、package.json 或 Makefile 可执行脚本。';
      for (const group of groups) {
        const section = document.createElement('section');
        const heading = document.createElement('h3');
        heading.textContent = group.label;
        section.append(heading, ...group.scripts.map((script) => renderRow(view, script)));
        list.append(section);
      }
    } catch (error) {
      fail(view, error);
    } finally {
      if (view === current) rescan.disabled = false;
    }
  }

  function open() {
    if (opener.disabled || !getSelectedSession()) return;
    if (!dialog.open) dialog.showModal();
    return scan();
  }

  function sync() {
    if (current && !matches(current)) {
      current = undefined;
      if (dialog.open) dialog.close();
    }
  }

  opener.onclick = open;
  rescan.onclick = scan;
  $('close').onclick = () => dialog.close();
  copy.onclick = () => copyWithFeedback(copyText, output.textContent, copy, '复制输出');
  return { open, sync };
}
