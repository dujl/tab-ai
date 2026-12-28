import { highlightCode } from './syntax-highlight.js';
import { preserveConversationScroll, createTranscriptPatch } from './transcript-scroll.js';
import { copyText } from './task-structure.js';
import { renderMarkdown, copyWithFeedback } from './markdown.js';
import { showReportDocument, showToolDetail } from './dashboard.js';
import { taskEventText } from './workbench.js';

export function createTranscriptView(
  container,
  { api, apiBlob, triggerBlobDownload, safe, node, daily, getState },
) {
  let transcriptCursor,
    transcriptStage = '',
    selected,
    pending,
    queued = false,
    transcriptLoaded = false,
    transcriptAfter = 0,
    transcriptUpdatedAfter = 0,
    transcriptMinId,
    transcriptController = new AbortController();
  const transcriptRows = new Map();
  // Distinguish edits even when a tool emits multiple updates in one millisecond.
  const toolVersions = new WeakMap();
  let toolVersion = 0;
  const imageUrls = new Set(),
    collapsedTools = new Set();
  let live = null,
    lastFrame,
    hydration,
    runningHint,
    preview,
    framePending = false;
  function resetPreview() {
    live = lastFrame = hydration = runningHint = preview = null;
    framePending = false;
    collapsedTools.clear();
    for (const url of imageUrls) URL.revokeObjectURL(url);
    imageUrls.clear();
  }

  function paintLive() {
    if (globalThis.document?.hidden) return;
    const streaming = !!(live?.text || live?.reasoning);
    const kind = streaming ? 'live' : runningHint ? 'hint' : null;
    if (!kind && !preview) return;
    const restore = preserveConversationScroll(container, { scrollContainer: container });
    if (preview && preview.kind !== kind) {
      preview.element.remove();
      preview = null;
    }
    if (kind && !preview) {
      const element = node(
        'article',
        streaming ? 'msg assistant live-stream-msg' : 'live-run-indicator',
      );
      element.dataset.scrollKey = 'preview';
      const label = node('span', 'live-label');
      const header = node('div', 'live-header');
      header.append(node('span', 'live-dot'), label);
      element.append(header);
      preview = { kind, element, label };
      if (streaming) {
        const reasoning = node('details', 'live-reasoning'),
          snippet = node('div'),
          body = node('div', 'body');
        reasoning.append(node('summary', '', '思考过程'), snippet);
        element.append(reasoning, body);
        Object.assign(preview, { reasoning, snippet, body });
      }
      container.append(element);
    }
    if (streaming) {
      updateText(preview.label, '正在输出…');
      preview.reasoning.hidden = !live.reasoning;
      updateText(preview.snippet, live.reasoning.slice(-2000));
      if (preview.text !== live.text) {
        preview.text = live.text;
        renderMarkdown(preview.body, live.text, { onCopyCode: copyText });
      }
    } else if (preview) preview.label.textContent = runningHint;
    restore();
  }

  function setRunningHint(activeRun) {
    const hint = activeRun
      ? activeRun.tool
        ? '正在执行 ' + activeRun.tool + '…'
        : 'Agent 正在思考…'
      : null;
    if (!hint) {
      live = hydration = null;
    }
    if (hint === runningHint && (hint || !preview)) return;
    runningHint = hint;
    if (!live?.text && !live?.reasoning) paintLive();
  }

  function applyStreamDelta(event) {
    if (!selected || event.sessionId !== selected) return;
    const { runId, seq, kind } = event;
    if (lastFrame?.runId === runId && seq <= lastFrame.seq) return;
    if (kind === 'clear' || kind === 'end') {
      if (live && live.runId !== runId) return;
      hydration = live = null;
      lastFrame = { runId, seq };
      if (kind === 'end') runningHint = null;
      paintLive();
      return;
    }
    if (kind !== 'text' && kind !== 'reasoning') return;
    if (live?.runId !== runId) live = { runId, text: '', reasoning: '' };
    live[kind] += event.delta;
    live.seq = seq;
    lastFrame = { runId, seq };
    hydration?.frames.push(event);
    if (framePending) return;
    framePending = true;
    const { signal } = transcriptController;
    const draw = () => {
      if (signal.aborted) return;
      framePending = false;
      paintLive();
    };
    if (globalThis.requestAnimationFrame) requestAnimationFrame(draw);
    else queueMicrotask(draw);
  }

  async function hydrateLiveStream() {
    if (!selected) return;
    const { signal } = transcriptController;
    const request = (hydration = { before: lastFrame, frames: [] });
    try {
      const { stream } = await api('/sessions/' + selected + '/live-stream', undefined, signal);
      if (signal.aborted || hydration !== request) return;
      const { before, frames } = request;
      if (!stream) {
        if (!frames.length) live = null;
      } else {
        const { runId, seq, text, reasoning } = stream;
        if (frames.length && frames.at(-1).runId !== runId) return;
        if (before?.runId === runId && before.seq >= seq) return paintLive();
        // Reading the snapshot flushes pending SSE deltas. Keep the full prefix
        // and replay only frames that arrived after that snapshot.
        live = { runId, seq, text, reasoning };
        for (const frame of frames) {
          if (frame.runId !== runId || frame.seq <= live.seq) continue;
          live[frame.kind] += frame.delta;
          live.seq = frame.seq;
        }
        lastFrame = { runId, seq: live.seq };
      }
      paintLive();
    } catch (error) {
      if (!signal.aborted && error.status !== 404) throw error;
    } finally {
      if (hydration === request) hydration = null;
    }
  }
  function reset(id, stage = '') {
    selected = id;
    transcriptStage = stage;
    pending = undefined;
    queued = false;
    transcriptController.abort();
    resetPreview();
    transcriptController = new AbortController();
    transcriptRows.clear();
    transcriptMinId = transcriptCursor = undefined;
    transcriptAfter = transcriptUpdatedAfter = 0;
    transcriptLoaded = false;
    container.replaceChildren();
  }
  function mergeTranscript(events) {
    for (const event of events) {
      const previous = transcriptRows.get(event.id);
      if (previous && previous.at === event.at && previous.text === event.text) continue;
      transcriptRows.set(event.id, event);
      if (event.type === 'tool' || event.type === 'agent_tool')
        toolVersions.set(event, ++toolVersion);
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
  async function load(id) {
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
    if (globalThis.document?.hidden) return;
    mergeTranscript(changes);
    transcriptUpdatedAfter = Math.max(transcriptUpdatedAfter, page.maxAt ?? 0);
    if (!transcriptLoaded || changes.length)
      renderEvents([...transcriptRows.values()].sort((a, b) => a.id - b.id));
    transcriptLoaded = true;
  }

  // Coalesce bursts within this pane. A switch starts immediately even if the
  // old fetch hasn't observed its abort yet.
  function refresh() {
    if (!selected) return;
    if (pending) {
      queued = true;
      return pending;
    }
    const { signal } = transcriptController;
    pending = (async () => {
      try {
        do {
          queued = false;
          await load(selected);
        } while (!signal.aborted && queued);
      } finally {
        if (!signal.aborted) pending = undefined;
      }
    })();
    return pending;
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
  async function localImage(file, figure, alt, caller, event) {
    const { signal } = transcriptController;
    const params = new URLSearchParams({ path: file.path, eventId: String(event.id) });
    if (event.stageId) params.set('stageId', event.stageId);
    try {
      const blob = await apiBlob(`/sessions/${caller}/workspace-document/raw?${params}`, {
        signal,
      });
      if (signal.aborted || !container.contains(figure)) return;
      // SVG is served as a download. Keep it in an image context with an
      // opaque origin even if the user opens the image in another tab.
      let url;
      if (/\.svg$/i.test(file.path)) {
        url = await new Promise((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(reader.result);
          reader.onerror = () => reject(reader.error);
          reader.readAsDataURL(blob.slice(0, blob.size, 'image/svg+xml'));
        });
        if (signal.aborted) return;
      } else {
        url = URL.createObjectURL(blob);
        imageUrls.add(url);
      }
      const image = node('img');
      image.alt = alt || file.path;
      image.onload = () => {
        if (signal.aborted || !container.contains(figure)) return;
        const restore = preserveConversationScroll(container, { scrollContainer: container });
        const button = node('button');
        button.type = 'button';
        button.title = '打开完整图片';
        button.onclick = (e) => {
          e.preventDefault();
          e.stopPropagation();
          void safe(() =>
            openWorkspaceDocument(file, caller, { eventId: event.id, stageId: event.stageId }),
          )();
        };
        button.append(image);
        figure.replaceChildren(button);
        restore();
      };
      image.src = url;
    } catch {
      // The readable placeholder survives workspace restrictions and failed loads.
    }
  }
  function transcriptMessage(kind, author, event, text) {
    const message = node('article', 'message ' + kind),
      content = node('div', 'message-content'),
      meta = node('div', 'meta'),
      at = new Date(event.at),
      timestamp = node(
        'time',
        '',
        at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }),
      );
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
            onCopyCode: copyText,
            onLocalImage: (file, figure, alt) => void localImage(file, figure, alt, caller, event),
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
        const restore = preserveConversationScroll(container);
        messageFormats.set(key, messageFormats.get(key) === 'raw' ? 'formatted' : 'raw');
        draw();
        restore();
      };
      const copy = node('button', 'msg-copy', '复制');
      copy.type = 'button';
      copy.onclick = () => copyWithFeedback(copyText, text, copy, '复制');
      meta.append(toggle, copy);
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
  const toolNames = {
    running: '等待工具结果',
    waiting: '待审批',
    waiting_answer: '待回答',
    blocked: '未执行',
    completed: '已完成',
    failed: '失败',
    interrupted: '已中断',
    unknown: '结果未上报',
  };
  const toolViews = new WeakMap();
  function updateText(element, text) {
    if (element.textContent !== text) element.textContent = text;
  }
  function patchTool(item, key, tool) {
    if (!item) {
      item = node('details', 'tool-item');
      item.dataset.key = key;
      const row = node('summary', 'tool-row'),
        detail = node('div', 'tool-detail');
      const fields = {
        status: node('span', 'tool-status'),
        name: node('button', 'tool-name tool-detail-open'),
        preview: node('span', 'tool-preview'),
        duration: node('span', 'tool-duration'),
        label: node('div'),
        inputLabel: node('strong', '', '调用内容'),
        input: node('pre'),
        outputLabel: node('strong', '', '执行结果'),
        output: node('pre'),
        exit: node('span'),
      };
      toolViews.set(item, fields);
      const caller = selected;
      const expand = node('button', 'tool-detail-read', '展开阅读');
      for (const button of [fields.name, expand]) {
        button.type = 'button';
        button.dataset.toolDetailKey = key + (button === expand ? ':detail' : ':name');
        button.onclick = (event) => {
          event.preventDefault();
          event.stopPropagation();
          const focusKey = event.currentTarget.dataset.toolDetailKey;
          showToolDetail(fields.tool, {
            isCurrent: () => selected === caller,
            returnFocus: () =>
              [...container.querySelectorAll('[data-tool-detail-key]')].find(
                (element) => element.dataset.toolDetailKey === focusKey,
              ),
          });
        };
      }
      row.append(fields.status, fields.name, fields.preview, fields.duration);
      detail.append(
        expand,
        fields.label,
        fields.inputLabel,
        fields.input,
        fields.outputLabel,
        fields.output,
        fields.exit,
      );
      item.append(row, detail);
    }
    const f = toolViews.get(item);
    const previous = f.tool;
    if (
      previous &&
      Object.keys(previous).length === Object.keys(tool).length &&
      Object.keys(tool).every((key) => previous[key] === tool[key])
    )
      return item;
    f.tool = tool;
    f.status.dataset.status = tool.status;
    updateText(f.status, toolNames[tool.status] || tool.status);
    if (previous?.name !== tool.name) {
      updateText(f.name, tool.name);
      f.name.title = tool.name;
      f.name.setAttribute('aria-label', '查看完整工具详情：' + tool.name);
      updateText(f.label, tool.name);
    }
    f.label.hidden = !(
      tool.name?.length > 6 ||
      (!tool.input && !tool.output && tool.exitCode === undefined)
    );
    f.preview.hidden = f.inputLabel.hidden = f.input.hidden = !tool.input;
    f.output.hidden = f.outputLabel.hidden = !tool.output;
    f.exit.hidden = tool.exitCode === undefined;
    f.duration.hidden = tool.durationMs === undefined;
    if (previous?.input !== tool.input || previous?.name !== tool.name) {
      updateText(f.preview, tool.input ? toolPreview(tool) : '');
      updateText(f.input, tool.input || '');
    }
    if (previous?.output !== tool.output || previous?.name !== tool.name) {
      const output = tool.output || '';
      const diff =
        output.startsWith('diff --git ') ||
        (tool.name === '修改文件' && /^(?:@@|diff --git |[+-])/m.test(output));
      f.outputLabel.textContent = '执行结果';
      if (diff) {
        const copy = node('button', 'tool-copy-patch', '复制补丁');
        copy.type = 'button';
        copy.onclick = () => copyWithFeedback(copyText, output, copy, '复制补丁');
        f.outputLabel.append(copy);
        const code = node('code', 'language-diff');
        highlightCode(code, output, 'diff');
        f.output.classList.add('tool-diff-pre');
        f.output.replaceChildren(code);
      } else {
        f.output.classList.remove('tool-diff-pre');
        f.output.textContent = output;
      }
    }
    updateText(f.exit, f.exit.hidden ? '' : '退出码 ' + tool.exitCode);
    updateText(
      f.duration,
      f.duration.hidden
        ? ''
        : tool.durationMs < 1000
          ? Math.round(tool.durationMs) + ' ms'
          : (tool.durationMs / 1000).toFixed(1) + ' 秒',
    );
    return item;
  }

  function patchTools(group, event) {
    if (!group) {
      group = node('details', 'tool-run');
      group.dataset.key = event.id;
      const heading = node('summary', 'tool-heading');
      heading.append(node('span', 'tool-count'));
      group.append(heading);
      group.addEventListener('toggle', () => {
        if (group.open) collapsedTools.delete(group.dataset.key);
        else collapsedTools.add(group.dataset.key);
      });
    }
    const [heading, ...items] = group.children;
    const tools = [...event.tools.values()];
    updateText(heading.children[0], '工具调用 · ' + tools.length + ' 次');
    const badges = new Map([...heading.children].slice(1).map((el) => [el.dataset.status, el]));
    let index = 1;
    for (const status of [
      'failed',
      'waiting',
      'waiting_answer',
      'running',
      'interrupted',
      'blocked',
      'unknown',
    ]) {
      const count = tools.filter((tool) => tool.status === status).length;
      const badge = badges.get(status);
      if (!count) {
        badge?.remove();
        continue;
      }
      const flag = badge || node('span', 'tool-status');
      if (!badge) {
        flag.dataset.status = status;
        heading.insertBefore(flag, heading.children[index] || null);
      }
      updateText(flag, count + ' 项' + toolNames[status]);
      index++;
    }
    const byKey = new Map(items.map((el) => [el.dataset.key, el]));
    tools.forEach((tool, i) => {
      const key = event.id + ':' + tool.id;
      const item = patchTool(byKey.get(key), key, tool);
      byKey.delete(key);
      if (item !== group.children[i + 1]) group.insertBefore(item, group.children[i + 1] || null);
    });
    for (const item of byKey.values()) item.remove();
    if (
      !group.open &&
      !collapsedTools.has(event.id) &&
      tools.some((tool) => ['running', 'failed'].includes(tool.status))
    )
      group.open = true;
    return group;
  }
  const parsedEvents = new WeakMap();
  function eventPayload(event) {
    if (!parsedEvents.has(event)) parsedEvents.set(event, JSON.parse(event.text));
    return parsedEvents.get(event);
  }
  function renderEvents(events, { prepend = false } = {}) {
    const state = getState();
    const restoreScroll = preserveConversationScroll(container, {
      prepend,
      scrollContainer: container,
    });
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
          const group = groups.get(tool.runId);
          group.versions.push(toolVersions.get(event));
          const tools = group.tools,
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
        keep(key, item.versions.join(','), (prior) => patchTools(prior, item));
        continue;
      } else if (item.type === 'stage-boundary') {
        const count = boundaries.get(item.id) ?? 0;
        boundaries.set(item.id, count + 1);
        key = 'stage:' + item.id + (count ? ':' + count : '');
        signature = item.label;
      }
      keep(key, signature, () => renderItem(item));
    }
    if (!visible.length && !preview)
      keep('empty', true, () =>
        node('p', 'empty-messages', '会话已就绪。发送第一条消息，让 Agent 开始工作。'),
      );
    if (preview) keep('preview', preview.element, () => preview.element);
    commit();
    restoreScroll();
  }

  return {
    reset,
    refresh,
    hydrateLiveStream,
    applyStreamDelta,
    setRunningHint,
    get loaded() {
      return transcriptLoaded;
    },
  };
}
