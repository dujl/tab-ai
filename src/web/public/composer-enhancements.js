export function extractMentionTrigger(text, cursorPos) {
  const match = /(?:^|\s)@([^\s@]*)$/.exec(text.slice(0, cursorPos));
  return match ? { start: cursorPos - match[1].length - 1, end: cursorPos, query: match[1] } : null;
}

export function extractSlashTrigger(text, cursorPos) {
  const match = cursorPos === text.length && /^\/([^\s/]*)$/.exec(text);
  return match ? { query: match[1].toLowerCase() } : null;
}

export function filterSlashCommands(commands, query) {
  const q = query.toLowerCase();
  const prefix = [],
    other = [];
  for (const command of commands) {
    const terms = [
      command.id.replace(/^\//, ''),
      command.label,
      ...[command.keywords ?? []].flat(),
    ].map((term) => term.toLowerCase());
    if (terms.some((term) => term.startsWith(q))) prefix.push(command);
    else if (terms.some((term) => term.includes(q))) other.push(command);
  }
  return prefix.concat(other);
}

export function shouldAutoAttachPaste(text, rawPasteRequested, threshold = 32_768) {
  return !rawPasteRequested && typeof text === 'string' && text.length > threshold;
}

export function findUnmetDependencies(task, tasks = []) {
  if (!task?.dependencies?.length) return [];
  const byId = new Map(tasks.map((t) => [t.id, t]));
  return task.dependencies.flatMap((id) => {
    const dep = byId.get(id);
    return dep?.state === 'completed'
      ? []
      : [
          {
            id,
            title: dep?.title || '未知任务',
            state: dep?.state ?? 'missing',
            sessionId: dep?.sessionId,
          },
        ];
  });
}

export function formatAttachmentSize(bytes) {
  if (bytes < 1024) return bytes + ' B';
  if (bytes < 1024 ** 2) return (bytes / 1024).toFixed(1) + ' KB';
  return (bytes / 1024 ** 2).toFixed(1) + ' MB';
}

export function syncTextareaHeight(textarea, maxHeight = 240) {
  const { style } = textarea;
  style.height = '';
  style.overflowY = 'hidden';
  if (!textarea.value) return;
  const height = textarea.scrollHeight;
  if (height) style.height = Math.min(height, maxHeight) + 'px';
  if (height > maxHeight) style.overflowY = 'auto';
}

// Each consumer owns a debounce timer and cancels its own lookup on dismissal.
export function createFileLookup(api) {
  let timer, controller;
  function cancel() {
    clearTimeout(timer);
    controller?.abort();
  }
  return {
    cancel,
    search(id, query, receive, fail) {
      cancel();
      controller = new AbortController();
      const { signal } = controller;
      timer = setTimeout(async () => {
        try {
          const result = await api(
            '/sessions/' + id + '/files?q=' + encodeURIComponent(query) + '&limit=20',
            undefined,
            signal,
          );
          if (!signal.aborted) receive(result.files);
        } catch (error) {
          if (!signal.aborted) fail(error);
        }
      }, 150);
    },
  };
}

// Keep focus and IME composition in the editor while navigating either list.
export function createOptions(input, list, accept) {
  let items = [],
    active = 0,
    moved = false;
  function highlight(index) {
    list.children[active]?.setAttribute('aria-selected', 'false');
    active = (index + items.length) % items.length;
    const row = list.children[active];
    row.setAttribute('aria-selected', 'true');
    input.setAttribute('aria-activedescendant', row.id);
    row.scrollIntoView({ block: 'nearest' });
  }
  function render(next, keepSelection = false) {
    // A delayed file response must not change the action selected with the arrow keys.
    const selected = keepSelection && moved && items[active];
    const index = selected
      ? next.findIndex((item) => item.kind === selected.kind && item.id === selected.id)
      : -1;
    moved = index >= 0;
    items = next;
    input.removeAttribute('aria-activedescendant');
    list.replaceChildren(
      ...items.map((item, index) => {
        const row = document.createElement('div');
        row.id = list.id + '-' + index;
        row.setAttribute('role', 'option');
        row.setAttribute('aria-selected', 'false');
        row.textContent = item.label;
        if (item.detail) {
          const detail = document.createElement('small');
          detail.textContent = item.detail;
          row.append(detail);
        }
        row.onmousedown = (event) => event.preventDefault();
        row.onclick = () => accept(item);
        return row;
      }),
    );
    if (items.length) highlight(Math.max(0, index));
  }
  function navigate(event, allowTab = false) {
    if (!items.length || event.isComposing || event.keyCode === 229) return;
    const { key } = event;
    if (key === 'ArrowDown' || key === 'ArrowUp') {
      moved = true;
      highlight(active + (key === 'ArrowDown' ? 1 : -1));
    } else if (key === 'Enter' || (allowTab && key === 'Tab')) accept(items[active]);
    else return;
    event.preventDefault();
    event.stopPropagation();
  }
  return { render, navigate };
}

export function insertMention(
  prompt,
  path,
  start = prompt.selectionStart,
  end = prompt.selectionEnd,
) {
  prompt.focus();
  prompt.setRangeText('@' + path + ' ', start, end, 'end');
  prompt.dispatchEvent(new Event('input', { bubbles: true }));
}

const $ = (id) => document.getElementById(id);
const button = (id) => /** @type {HTMLButtonElement} */ ($(id));

export function createComposerEnhancements({
  api,
  getToken,
  getSelected,
  showError,
  daily,
  showView,
}) {
  const prompt = /** @type {HTMLTextAreaElement} */ ($('prompt')),
    composer = $('composer'),
    popover = $('composer-popover');
  const lookup = createFileLookup(api);
  const commands = [
    ['diff', '打开 Git 改动与快照', 'work-diff-toggle'],
    ['plan', '切换规划 / 执行模式', 'composer-plan-toggle'],
    ['compact', '压缩当前会话上下文', 'compact-session'],
    ['reset', '重置当前会话上下文', 'reset-session'],
    ['workspace', '切换工作目录', 'workspace-settings'],
    ['relay', 'Agent 接力', 'agent-relay'],
    ['split', '开启/关闭双栏分屏盯盘', 'work-split-watch'],
    ['child', '新增子任务', daily ? 'child-new' : 'create-child-session'],
    ['scripts', '运行工作区快捷脚本', 'project-scripts-open'],
    ['analytics', '打开 Token 消耗分析视图'],
  ].map(([id, label, target]) => ({ id, label, target }));
  let rawPasteUntil = 0;
  function dismiss() {
    lookup.cancel();
    popover.hidden = true;
    options.render([]);
  }
  const options = createOptions(prompt, popover, (item) => {
    dismiss();
    if (item.file) {
      const trigger = extractMentionTrigger(prompt.value, prompt.selectionStart);
      if (trigger?.start === item.start && trigger.end === item.end && trigger.query === item.query)
        insertMention(prompt, item.file.path, trigger.start, trigger.end);
      return;
    }
    const target = item.target && button(item.target);
    if (target && (target.disabled || target.hidden || (!daily && item.id === 'split'))) {
      showError(
        new Error(
          '当前无法使用 /' +
            item.id +
            (item.id === 'split' && !daily ? '，请在工作台使用分屏盯盘。' : '。'),
        ),
      );
      return;
    }
    prompt.value = '';
    prompt.dispatchEvent(new Event('input', { bubbles: true }));
    if (target) target.click();
    else showView('analytics');
  });
  function suggest(items) {
    popover.hidden = !items.length;
    options.render(items);
  }
  function complete() {
    dismiss();
    const id = getSelected();
    if (!id || prompt.readOnly || prompt.selectionStart !== prompt.selectionEnd) return;
    const slash = extractSlashTrigger(prompt.value, prompt.selectionStart);
    if (slash) {
      suggest(
        filterSlashCommands(commands, slash.query).map((c) => ({
          ...c,
          label: '/' + c.id,
          detail: c.label,
        })),
      );
      return;
    }
    const mention = extractMentionTrigger(prompt.value, prompt.selectionStart);
    if (mention)
      lookup.search(
        id,
        mention.query,
        (files) => {
          if (id === getSelected() && prompt.selectionStart === mention.end)
            suggest(files.map((file) => ({ ...mention, label: file.path, file })));
        },
        showError,
      );
  }
  prompt.addEventListener('input', (event) => {
    syncTextareaHeight(prompt);
    if ('isComposing' in event && event.isComposing) dismiss();
    else complete();
  });
  prompt.addEventListener('compositionend', complete);
  prompt.addEventListener('click', complete);
  prompt.addEventListener('blur', dismiss);
  prompt.addEventListener('keydown', (event) => {
    if (event.isComposing || event.keyCode === 229) return;
    if ((event.metaKey || event.ctrlKey) && event.shiftKey && event.key.toLowerCase() === 'v')
      rawPasteUntil = Date.now() + 500;
    if (event.key === 'Escape') {
      if (!popover.hidden) {
        event.preventDefault();
        event.stopPropagation();
      }
      dismiss();
    } else if (['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) dismiss();
    else if (!popover.hidden) options.navigate(event, true);
  });

  const pending = new Map(),
    uploading = new Map();
  const chips = $('composer-attachments'),
    attach = button('composer-attach'),
    input = /** @type {HTMLInputElement} */ ($('composer-file-input'));
  const ids = (id) => (pending.get(id) || []).map((file) => file.id);
  const note = document.createElement('small');
  note.setAttribute('role', 'status');
  let controls;
  function sync(next) {
    if (next) controls = next;
    const { id, disabled, sending, child, sendDisabled } = controls;
    const files = pending.get(id) || [];
    const count = uploading.get(id) || 0;
    // During a full state render the settings panel applies its lock after session selection.
    if (next || composer.dataset.configLocked !== 'true')
      button('send').disabled = button('queue-send').disabled = sendDisabled || count > 0;
    attach.disabled = input.disabled = disabled || child || sending || files.length + count >= 10;
    chips.hidden = child || (!files.length && !count);
    chips.replaceChildren(
      ...files.map((file) => {
        const chip = document.createElement('span');
        chip.textContent = file.name + ' · ' + formatAttachmentSize(file.size);
        const remove = document.createElement('button');
        remove.type = 'button';
        remove.textContent = '×';
        remove.setAttribute('aria-label', '移除 ' + file.name);
        remove.disabled = sending;
        remove.onclick = () => {
          pending.set(
            id,
            files.filter((f) => f !== file),
          );
          sync();
        };
        chip.append(remove);
        return chip;
      }),
    );
    note.textContent = count
      ? '正在上传 ' + count + ' 个附件…'
      : files.some((file) => file.auto)
        ? '超长粘贴已自动转为附件（按 Cmd/Ctrl+Shift+V 可强制原文粘贴）'
        : '';
    if (note.textContent) chips.append(note);
  }
  async function upload(file, id, auto) {
    const token = getToken();
    try {
      const response = await fetch('/api/sessions/' + id + '/attachments', {
        method: 'POST',
        headers: {
          Authorization: 'Bearer ' + token,
          'Content-Type': file.type || 'application/octet-stream',
          'X-File-Name': encodeURIComponent(file.name),
        },
        body: file,
      });
      const result = await response.json();
      if (!response.ok) throw new Error(result.error || '附件上传失败');
      if (getToken() === token) pending.set(id, [...(pending.get(id) || []), { ...result, auto }]);
    } catch (error) {
      showError(new Error(file.name + ' · ' + error.message));
    } finally {
      const left = uploading.get(id) - 1;
      if (left) uploading.set(id, left);
      else uploading.delete(id);
      if (id === getSelected()) sync();
    }
  }
  function add(files, auto = false) {
    const id = getSelected();
    if (!id || !files.length) return;
    const count = uploading.get(id) || 0;
    if (ids(id).length + count + files.length > 10)
      return showError(new Error('每条消息最多 10 个附件。'));
    if (attach.disabled) return showError(new Error('当前无法上传附件。'));
    uploading.set(id, count + files.length);
    sync();
    for (const file of files) void upload(file, id, auto);
  }
  attach.onclick = () => input.click();
  input.onchange = () => {
    add([...input.files]);
    input.value = '';
  };
  composer.ondragover = (event) => {
    if (!event.dataTransfer.types.includes('Files')) return;
    event.preventDefault();
    if (!attach.disabled) composer.classList.add('drop-active');
  };
  composer.ondragleave = (event) => {
    if (!composer.contains(/** @type {Node} */ (event.relatedTarget)))
      composer.classList.remove('drop-active');
  };
  composer.ondrop = (event) => {
    composer.classList.remove('drop-active');
    if (!event.dataTransfer.files.length) return;
    event.preventDefault();
    add([...event.dataTransfer.files]);
  };
  prompt.addEventListener('paste', (event) => {
    const data = event.clipboardData;
    if (!data) return;
    const files = data.files?.length
      ? [...data.files]
      : [...(data.items || [])]
          .filter((item) => item.kind === 'file' || item.type.startsWith('image/'))
          .map((item) => item.getAsFile())
          .filter(Boolean);
    if (files.length) {
      event.preventDefault();
      add(files);
      return;
    }
    const text = data.getData('text/plain');
    if (
      controls &&
      !controls.disabled &&
      !controls.child &&
      !controls.sending &&
      shouldAutoAttachPaste(text, Date.now() <= rawPasteUntil)
    ) {
      event.preventDefault();
      add(
        [
          new File([text], 'pasted-text-' + Date.now() + '.txt', {
            type: 'text/plain; charset=utf-8',
          }),
        ],
        true,
      );
    }
  });
  return {
    sync,
    ids,
    dismiss,
    clear: (id) => pending.delete(id),
  };
}
