import { relayKey, confirmRelay, relayConfirmation } from './agent-relay.js';

const $ = (id) => document.getElementById(id);
const labels = { agent: 'Agent', model: '模型', effort: '思考深度' };
export function modelSettings(model, effort) {
  const options = model.efforts || [];
  const level = [effort, model.defaultEffort, options[0]?.id].find((v) =>
    options.some((o) => o.id === v),
  );
  return {
    model: model.id,
    ...(model.provider ? { provider: model.provider } : {}),
    ...(level ? { effort: level } : {}),
  };
}
export function createWorkSettings({ api, refresh, el, button, name, effortNames }) {
  const tools = el('div', 'work-execution'),
    menu = el('div', 'work-menu'),
    notice = el('div', 'work-feedback'),
    preview = el('div', 'work-preview'),
    buttons = {},
    saving = new Set();
  let node,
    state,
    anchor,
    version = '',
    generation = 0,
    stageId,
    previewSignature = '',
    reading = false,
    readGeneration = 0;
  const level = (id) => effortNames[id] || id || '默认';
  const composer = $('composer');
  menu.hidden = true;
  menu.id = 'work-options';
  document.body.append(menu);
  notice.setAttribute('role', 'status');
  preview.hidden = true;
  composer.prepend(preview, notice);
  $('stop').before(tools);
  for (const [k, label] of Object.entries(labels)) {
    const b = button('', () => open(k), 'work-pick');
    b.dataset.setting = k;
    b.setAttribute('aria-controls', menu.id);
    b.setAttribute('aria-expanded', 'false');
    buttons[k] = b;
    tools.append(b);
  }
  function feedback(text = '', failed = false) {
    notice.textContent = text;
    notice.classList.toggle('bad', failed);
  }
  function close(focus = false) {
    generation++;
    menu.hidden = true;
    menu.replaceChildren();
    anchor?.setAttribute('aria-expanded', 'false');
    if (focus) anchor?.focus({ preventScroll: true });
    anchor = undefined;
  }
  function place() {
    if (!anchor) return;
    const r = anchor.getBoundingClientRect();
    const above = r.top > innerHeight - r.bottom;
    menu.style.maxHeight =
      Math.max(75, Math.min(375, (above ? r.top : innerHeight - r.bottom) - 18)) + 'px';
    menu.style.left = Math.max(8, Math.min(r.left, innerWidth - menu.offsetWidth - 8)) + 'px';
    menu.style.top = Math.max(6, above ? r.top - menu.offsetHeight - 6 : r.bottom + 6) + 'px';
  }
  document.addEventListener('pointerdown', (e) => {
    if (anchor && !menu.contains(e.target) && !tools.contains(e.target)) close();
  });
  document.addEventListener('focusin', (e) => {
    if (anchor && !menu.contains(e.target) && !tools.contains(e.target)) close();
  });
  window.addEventListener('resize', place);
  window.addEventListener('scroll', place, true);
  document.addEventListener('keydown', (e) => {
    if (!anchor || e.isComposing) return;
    if (e.key === 'Escape') {
      e.preventDefault();
      close(true);
      return;
    }
    if (!['ArrowUp', 'ArrowDown'].includes(e.key)) return;
    const opts = [...menu.querySelectorAll('button:not(:disabled)')];
    if (!opts.length) return;
    e.preventDefault();
    const i = opts.indexOf(document.activeElement);
    opts[i < 0 ? 0 : (i + (e.key === 'ArrowDown' ? 1 : -1) + opts.length) % opts.length].focus();
  });
  function option(text, selected, fn, detail) {
    const b = button(
      '',
      () => {
        close(true);
        if (!selected) fn();
      },
      'work-option',
    );
    b.setAttribute('aria-pressed', String(selected));
    b.append(el('span', '', text));
    if (detail) b.append(el('small', '', detail));
    menu.append(b);
  }
  function block(kind) {
    if (!node?.session) return '';
    const s = node.session;
    if (saving.has(s.id)) return '正在保存';
    if (stageId) return '请先确认或取消接力';
    if (s.status === 'closed' || node.task?.state === 'cancelled') return '会话已关闭或任务已取消';
    if (s.status === 'detached') return '请先从原生终端交回会话';
    if (kind && kind !== 'agent' && !s.operation) return '';
    if (state.interactions.some((i) => i.sessionId === s.id)) return '请先处理审批或提问';
    if (s.operation || ['running', 'waiting'].includes(s.status)) return '本轮结束后可切换';
    return '';
  }
  function controls() {
    if (!node?.session) return;
    const s = node.session,
      settings = s.pendingSettings?.settings ?? s.settings;
    const values = {
      agent: name(s.agent),
      model: (s.pendingSettings ? '已排队 · ' : '') + (settings?.model || '原生模型'),
      effort: '思考 · ' + level(settings?.effort),
    };
    for (const [key, b] of Object.entries(buttons)) {
      const why = block(key);
      const text = values[key] + ' ▾';
      if (b.textContent !== text) b.textContent = text;
      b.disabled = !!why || (key === 'agent' && (!state.agentRelay || !!s.pendingInitialTask));
      b.setAttribute('aria-label', labels[key] + ' · ' + values[key]);
      b.title =
        why ||
        (key === 'agent' && s.pendingInitialTask
          ? '请先确认初始化'
          : labels[key] + ' · ' + values[key] + '，仅当前任务');
    }
    const locked = saving.has(s.id) || !!stageId;
    composer.dataset.configLocked = String(locked);
    if (locked) {
      $('send').disabled = true;
      $('queue-send').disabled = true;
      $('child-new').disabled = true;
    }
    if (anchor && block(anchor.dataset.setting)) close();
  }
  async function submit(id, path, payload, success) {
    if (node?.session?.id !== id || saving.has(id)) return;
    saving.add(id);
    close();
    controls();
    const confirming = payload.action === 'confirm';
    feedback(
      confirming
        ? '正在接力…'
        : payload.action === 'prepare'
          ? '正在核验目标 Agent，准备交接摘要…'
          : '正在保存…',
    );
    const same = () => node?.session?.id === id;
    try {
      if (confirming) {
        const stage = await confirmRelay(api, id, payload.stageId, payload.acceptFacts);
        if (same()) {
          feedback(stage.transition?.continueTask && !stage.transition.error ? success : '');
          if (!document.querySelector('dialog[open]')) $('prompt').focus();
        }
      } else {
        const result = await api('/sessions/' + id + '/' + path, payload);
        if (same())
          feedback(path === 'settings' && result.queued ? '模型设置已排队，下一轮生效' : success);
      }
    } catch (err) {
      if (same()) feedback(err.message, true);
    } finally {
      saving.delete(id);
      if (same()) controls();
      await refresh();
    }
  }
  async function open(kind) {
    const b = buttons[kind],
      toggle = anchor === b;
    close();
    if (toggle || block(kind) || !node?.session) return;
    anchor = b;
    anchor.setAttribute('aria-expanded', 'true');
    feedback();
    menu.hidden = false;
    const token = generation,
      s = node.session,
      id = s.id;
    const title = el('p', '', labels[kind] + ' · 仅当前任务');
    menu.append(title);
    if (kind !== 'agent' && (s.pendingSettings || ['running', 'waiting'].includes(s.status)))
      menu.append(
        el(
          'p',
          '',
          s.pendingSettings
            ? '模型设置已排队，下一轮生效'
            : '当前轮保持原设置，修改将在下一轮生效。',
        ),
      );
    if (kind === 'agent') {
      const stage = state.agentStageStates?.[id]?.find((t) => t.id === s.currentStageId);
      const fresh =
        (!node.task || (node.task.deferred && node.task.state === 'waiting')) &&
        !s.nativeId &&
        ['initial', 'reset'].includes(stage?.reason);
      title.textContent += fresh ? ' · 尚未开始，直接切换' : ' · 选择后预览接力';
      for (const a of state.agentCatalog)
        option(a.name, a.id === s.agent, () => {
          try {
            const payload = fresh
              ? {
                  action: 'switch-draft',
                  agent: a.id,
                  stageId: stage.id,
                  revision: s.settingsRevision ?? 0,
                }
              : {
                  action: 'prepare',
                  agent: a.id,
                  key: relayKey(),
                  continueTask: false,
                  expectedStageId: s.currentStageId,
                  expectedRevision: s.settingsRevision ?? 0,
                };
            void submit(
              id,
              'relay',
              payload,
              fresh ? '已切换到 ' + a.name + '，沿用目标 Agent 默认模型。' : '',
            );
          } catch (e) {
            feedback(e.message, true);
          }
        });
      menu.append(
        button(
          'Agent 接力…',
          () => {
            close();
            $('agent-relay').click();
          },
          'work-advanced',
        ),
      );
      place();
      return;
    }
    const loading = el('p', '', '正在读取可选模型…');
    menu.append(loading);
    place();
    try {
      const data = await api('/sessions/' + id + '/settings');
      if (token !== generation) return;
      loading.remove();
      if (data.revision !== (s.settingsRevision ?? 0)) {
        close();
        feedback('其他端已更新配置，已请求刷新，请重新选择。', true);
        await refresh();
        return;
      }
      const { models, error } = data.capabilities;
      if (!models.length) throw Error(error || '当前 Agent 没有可选模型。');
      const settings = data.pendingSettings?.settings ?? data.settings,
        model = models.find((m) => m.id === settings?.model);
      const apply = (next) =>
        void submit(
          id,
          'settings',
          { settings: next, revision: data.revision },
          node.task?.failure?.kind === 'model' ? '' : '已保存，当前任务下一轮生效。',
        );
      if (kind === 'effort') {
        const levels = (target) => {
          menu.replaceChildren(title);
          title.textContent = (target.label || target.id) + ' · 思考深度';
          if (!target.efforts.length) menu.append(el('p', '', '当前模型不提供思考深度选项。'));
          for (const e of target.efforts)
            option(level(e.id), target === model && e.id === settings?.effort, () =>
              apply(modelSettings(target, e.id)),
            );
          place();
        };
        if (model) levels(model);
        else {
          const available = models.filter((m) => m.efforts.length);
          title.textContent = available.length
            ? '先选模型，再选深度，选完一起保存'
            : '此 Agent 没有可选思考深度。';
          for (const m of available)
            menu.append(button((m.label || m.id) + ' ›', () => levels(m), 'work-option'));
        }
      } else {
        for (const m of models) {
          const next = modelSettings(m, settings?.effort);
          const change = settings?.effort && settings.effort !== next.effort;
          const hint = change
            ? next.effort
              ? '思考将改为' + level(next.effort)
              : '无思考档位'
            : !settings?.effort && next.effort
              ? '思考 · ' + level(next.effort)
              : '';
          option(
            m.label || m.id,
            m.id === settings?.model && composer.dataset.recoveryAction !== 'choose',
            () => apply(next),
            [m.provider, m.id === node.task?.failure?.model ? '上轮不可用，重新验证' : '', hint]
              .filter(Boolean)
              .join(' · '),
          );
        }
      }
      place();
    } catch (e) {
      if (token !== generation) return;
      loading.remove();
      menu.append(
        el('p', 'bad', e.message),
        button('重试', () => {
          close();
          void open(kind);
        }),
      );
      place();
    }
  }
  function clearPreview() {
    readGeneration++;
    reading = false;
    stageId = undefined;
    previewSignature = '';
    preview.hidden = true;
    preview.replaceChildren();
  }
  async function inspect(id, stage) {
    if (reading) return;
    reading = true;
    const token = readGeneration;
    try {
      const data = await api('/sessions/' + id + '/relay');
      if (token !== readGeneration) return;
      const t = data.stages.find((t) => t.id === stage && t.state === 'preparing');
      if (!t) return;
      const report = t.report,
        ready = report?.state === 'ready',
        limited = ready && report.quality !== 'generated';
      const signature = JSON.stringify([t, data.locked, block(), saving.has(id)]);
      if (signature === previewSignature) return;
      previewSignature = signature;
      preview.replaceChildren(
        el(
          'strong',
          '',
          name(node.agent) + ' → ' + name(t.agent) + ' · ' + (t.settings?.model || '目标默认模型'),
        ),
      );
      preview.append(
        el(
          'p',
          '',
          t.stale
            ? '任务已变化，请取消后重新准备。'
            : report?.body?.summary ||
                t.transition?.error ||
                (report?.state === 'failed' ? '报告生成失败，请取消后重试。' : '正在准备交接摘要…'),
        ),
      );
      preview.append(
        el(
          'small',
          '',
          [
            t.executionLabel || t.approval?.label,
            '新上下文，临时授权不继承，子任务配置保留',
            t.transition?.continueTask ? '确认后立即继续执行' : '确认后等待输入',
          ]
            .filter(Boolean)
            .join(' · '),
        ),
      );
      if (t.transition?.policyAdjustedNote)
        preview.append(el('small', '', '策略调整：' + t.transition.policyAdjustedNote));
      if (report?.warning) preview.append(el('p', 'bad', report.warning));
      const tools = el('div', 'work-preview-actions');
      const facts = el('input');
      if (limited) {
        facts.type = 'checkbox';
        const label = el('label', '');
        label.append(facts, ' 已核对事实版报告，接受资料缺失与未验证项');
        preview.append(label);
      }
      const confirm = button(
        '',
        () => {
          const request = submit(
            id,
            'relay',
            { action: 'confirm', stageId: stage, acceptFacts: facts.checked },
            '已切换到 ' + name(t.agent) + '，已请求继续任务。',
          );
          update();
          void request.finally(update);
        },
        'primary',
      );
      const retryReport =
        report?.state === 'failed' || limited
          ? button(
              '重新生成总结',
              () =>
                void submit(
                  id,
                  'relay',
                  { action: 'retry-report', stageId: stage },
                  '已重新排队生成交接报告。',
                ),
            )
          : undefined;
      const update = () => {
        const status = relayConfirmation(t, data.locked || saving.has(id), facts.checked);
        confirm.disabled = status.disabled;
        confirm.textContent = status.label;
        cancel.disabled = facts.disabled = data.locked || saving.has(id);
        if (retryReport) retryReport.disabled = data.locked || saving.has(id);
      };
      facts.onchange = update;
      const cancel = button(
        '取消接力',
        () => void submit(id, 'relay', { action: 'cancel', stageId: stage }, '已保留原 Agent。'),
      );
      update();
      tools.append(
        button('完整报告与设置…', () => $('agent-relay').click()),
        ...(retryReport ? [retryReport] : []),
        cancel,
        confirm,
      );
      preview.append(tools);
    } catch (e) {
      if (token === readGeneration) {
        previewSignature = '';
        preview.textContent = e.message;
      }
    } finally {
      if (token === readGeneration) reading = false;
    }
  }
  return function update(next, latest) {
    const s = next?.session;
    const changed = node?.session?.id !== s?.id;
    if (
      !changed &&
      node?.session?.pendingSettings?.id &&
      node.session.pendingSettings.id === s?.settingsQueueResult?.id
    )
      feedback(s.settingsQueueResult.message);
    node = next;
    state = latest;
    const key = JSON.stringify([
      s?.id,
      s?.currentStageId,
      s?.workspace,
      s?.agent,
      s?.settingsRevision,
    ]);
    if (key !== version) {
      if (anchor && !changed) feedback('此任务的配置已更新，请重新选择。');
      if (changed) feedback();
      version = key;
      close();
      clearPreview();
    }
    if (!s) return;
    const stage = state.agentStageStates?.[s.id]?.find((t) => t.state === 'preparing');
    if (stage?.id !== stageId) {
      clearPreview();
      stageId = stage?.id;
      if (stage) {
        preview.hidden = false;
        preview.textContent = '正在读取交接摘要…';
      }
    }
    controls();
    if (stage) void inspect(s.id, stage.id);
  };
}
