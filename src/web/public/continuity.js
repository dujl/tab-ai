import { confirmAction } from './action-dialog.js';

// Keep platform routing values out of labels. Full values are only used for
// server requests. Use short suffixes when people need to verify an identity.
export function chatLabel({ route, name }, channels, platforms) {
  const bot = channels.find((c) => c.id === route.account);
  return [
    platforms[route.platform],
    name || bot?.displayName || '机器人',
    '用户尾号 ' + route.sender.slice(-6),
  ]
    .filter(Boolean)
    .join(' · ');
}

const inputLabels = {
  unavailable: '此入口已失效',
  discover: '仅可查找',
  read: '可查看，未开放补充要求',
  resume: '需重新进入对话',
  confirm: '任务有更新，发送时需确认',
  direct: '可直接发送',
};
const deliveryLabels = {
  pending: '待发送',
  offline: '连接不可用',
  sent: '已投递',
  sending: '发送中',
  unconfirmed: '结果待核对',
  cancelled: '已取消',
};
const connectionLabels = {
  ready: '已连接',
  starting: '连接中',
  connecting: '连接中',
  error: '连接失败',
  stopped: '已停止',
};

export function entryRows(grant, platform, title, connected, now = Date.now()) {
  const status = grant.input === 'direct' && grant.focusUntil <= now ? 'resume' : grant.input;
  const resume = platform === 'lark' ? '发送「接管 ' + title + '」' : '发送 /tab work 选择任务';
  const hint = status === 'resume' || status === 'discover' ? resume : '';
  const rows = [{ name: '私聊主窗口', status: inputLabels[status] || '请核对授权', hint }];
  for (const place of grant.locations || []) {
    rows.push({
      name: place.label,
      status: place.group ? '@机器人 发送' : '可直接发送',
      hint: place.group ? place.scope + '可操作，群消息全员可见' : '长期绑定，不受私聊对话超时影响',
    });
  }
  if (!connected && status !== 'unavailable') for (const row of rows) row.status = '机器人未连接';
  return rows;
}
export function createContinuity({ api, refresh, current, selectSession, platforms, el, button }) {
  const seenKey = 'tab-ai-continuity-seen';
  const dialog = el('dialog', 'continuity'),
    head = el('div', 'continuity-head'),
    tabs = el('div', 'continuity-tabs'),
    content = el('section', 'continuity-content'),
    error = el('div', 'form-error');
  dialog.id = 'continuity-dialog';
  dialog.setAttribute('aria-label', '聊天接续');
  error.setAttribute('role', 'alert');
  head.append(
    el('h2', '', '聊天接续'),
    button('关闭', () => dialog.close()),
  );
  dialog.append(head, tabs, error, content);
  document.body.append(dialog);
  let node,
    selected,
    tab = '当前任务',
    generation = 0,
    proof = '',
    seen = '';
  try {
    seen = localStorage.getItem(seenKey) ?? localStorage.getItem('tab-ai-phone-seen') ?? '';
  } catch {}
  const launch = document.getElementById('continuity-launch');
  const badge = document.getElementById('continuity-count');
  launch.onclick = open;
  function updateLaunch(state) {
    const latest = state?.activity.find((a) => a.actor !== '工作台');
    const unread = latest && latest.id !== seen;
    const count = state?.requests?.length || 0;
    badge.hidden = !count && !unread;
    badge.textContent = count ? (count > 99 ? '99+' : String(count)) : '';
    launch.title = count
      ? '聊天接续 · ' + count + ' 待验证'
      : unread
        ? '聊天接续 · 有来自聊天的更新'
        : '聊天接续与授权';
    launch.setAttribute('aria-label', launch.title);
  }
  const field = (label, input) => {
    const l = el('label', 'continuity-field', label);
    l.append(input);
    return l;
  };
  const pick = (items) => {
    const s = el('select');
    s.append(...items.map(([id, name]) => new Option(name, id)));
    return s;
  };
  const check = (label, checked) => {
    const l = el('label', 'continuity-check'),
      input = el('input');
    input.type = 'checkbox';
    input.checked = checked;
    l.append(input, document.createTextNode(label));
    return { l, input };
  };
  const note = (text) => el('p', 'continuity-note', text);
  const box = () => el('div', 'continuity-panel');
  const run = (fn) => async (e) => {
    const b = e?.currentTarget;
    if (b) b.disabled = true;
    error.textContent = '';
    try {
      await fn();
    } catch (err) {
      error.textContent = err.message;
      dialog.scrollTop = 0;
    } finally {
      if (b) b.disabled = false;
    }
  };
  const action = (label, fn, cls) => button(label, run(fn), cls);
  async function confirmChange(title, detail) {
    const seq = generation;
    if (!(await confirmAction(title, detail))) return false;
    if (!dialog.open || seq !== generation) throw Error('接续信息已更新，请重新核对后操作。');
    return true;
  }
  const verificationState = (state) =>
    JSON.stringify(tab === '待验证' ? state?.requests : [state?.challenges, state?.invitations]);
  function update(n) {
    node = n;
    const state = current()?.continuity;
    updateLaunch(state);
    if (dialog.open && ['关联私聊', '待验证'].includes(tab) && proof !== verificationState(state))
      void draw();
  }
  function open() {
    selected = node?.session
      ? { key: node.key, sid: node.session.id, title: node.title }
      : undefined;
    tab = current()?.continuity?.requests?.length
      ? '待验证'
      : !current()?.continuity?.links.length
        ? '关联私聊'
        : selected
          ? '当前任务'
          : '接续动态';
    dialog.showModal();
    void draw();
  }
  const label = (l) => chatLabel(l, current().channels, platforms);
  const botName = (account) =>
    current().channels.find((c) => c.id === account)?.displayName || '机器人';
  async function redraw() {
    await refresh();
    await draw();
  }
  function taskPicker(targets) {
    const list = pick([]),
      filter = el('input');
    filter.type = 'search';
    filter.placeholder = '按任务标题或目标筛选';
    const update = () => {
      const needle = filter.value.trim().toLowerCase();
      list.replaceChildren(
        new Option('请选择一个任务', ''),
        ...targets
          .filter((t) => (t.title + t.objective).toLowerCase().includes(needle))
          .map(
            (t) =>
              new Option(
                [
                  t.title,
                  new Date(t.createdAt).toLocaleString('zh-CN'),
                  t.objective && t.objective !== t.title ? t.objective.slice(0, 36) : '',
                ]
                  .filter(Boolean)
                  .join(' · '),
                t.key,
              ),
          ),
      );
      if (list.options.length === 1) list.options[0].text = '没有匹配的任务';
    };
    update();
    filter.oninput = update;
    return { list, filter };
  }
  const privateChat = (item) => label(item) + ' · 私聊尾号 ' + item.route.conversation.slice(-6);
  function invitationForm({ routes, targets }, body) {
    if (!routes.length || !targets.length) {
      body.append(
        note(
          !routes.length
            ? '暂无可邀请的飞书私聊。请本人在飞书私聊发送「接管 任务名」并点「申请关联」，再到「待验证」核对申请。'
            : '暂无可接续的工作台任务。',
        ),
      );
      return;
    }
    const chat = pick([['', '请选择本人私聊'], ...routes.map((r) => [r.id, privateChat(r)])]);
    const { filter, list } = taskPicker(targets);
    const scope =
      '本人在私聊确认后，仅可查看和补充此任务。不开放下级或今后的新任务，不授予审批权，也不自动执行。';
    const create = action(
      '准备单任务邀请',
      async () => {
        const route = routes.find((r) => r.id === chat.value);
        const target = targets.find((t) => t.key === list.value);
        if (!route || !target) throw Error('请先选择本人私聊和任务。');
        const detail = [
          '为以下私聊准备 24 小时有效的邀请？',
          privateChat(route),
          list.selectedOptions[0].text,
          scope,
        ].join('\n');
        if (!(await confirmChange('准备单任务邀请', detail))) return;
        await api('/continuity/invitations', {
          route: route.id,
          key: target.key,
          revision: target.revision,
        });
        await redraw();
      },
      'primary',
    );
    const check = () => (create.disabled = !chat.value || !list.value);
    chat.onchange = list.onchange = check;
    filter.addEventListener('input', check);
    check();
    body.append(
      field('飞书私聊', chat),
      field('筛选', filter),
      field('指定任务', list),
      note(scope),
      create,
    );
    chat.focus();
  }
  function invitations(state) {
    const root = el('section', 'continuity-invitations');
    const body = el('div');
    body.id = 'continuity-invite-options';
    body.hidden = true;
    const toggle = action('邀请已有飞书私聊', async () => {
      if (!body.hidden) {
        toggle.setAttribute('aria-expanded', 'false');
        body.hidden = true;
        body.replaceChildren();
        return;
      }
      const options = await api('/continuity/invitations/options');
      if (!dialog.open || !body.isConnected) return;
      toggle.setAttribute('aria-expanded', 'true');
      body.hidden = false;
      invitationForm(options, body);
    });
    toggle.setAttribute('aria-controls', body.id);
    toggle.setAttribute('aria-expanded', 'false');
    root.append(toggle, note('本人可直接在私聊中确认。邀请保留 24 小时，不主动发消息。'), body);
    for (const invite of state.invitations || []) {
      const row = el('div', 'continuity-invite-pending');
      const name = current().channels.find((c) => c.id === invite.route.account)?.displayName;
      const chat = privateChat({ route: invite.route, name });
      row.append(
        el('strong', '', '待私聊确认 · ' + invite.title),
        note(chat + '\n' + new Date(invite.expires).toLocaleString('zh-CN') + ' 失效'),
        note(
          '回到该飞书私聊，发送「关联工作台」或「接管 ' +
            invite.title +
            '」，点「确认关联并继续」。',
        ),
        action('撤销邀请', async () => {
          if (
            !(await confirmChange('撤销邀请', '撤销「' + invite.title + '」的接续邀请？\n' + chat))
          )
            return;
          await api('/continuity/invitations/' + invite.id + '/revoke', {});
          await redraw();
        }),
      );
      root.append(row);
    }
    content.append(root);
  }
  function pairing(state) {
    if (current().channels.some((c) => c.type === 'lark') || state.invitations?.length)
      invitations(state);
    const choices = current().channels.map((c) => [
      c.id,
      [platforms[c.type], c.displayName, connectionLabels[c.connection?.state] || '未连接']
        .filter(Boolean)
        .join(' · '),
    ]);
    const bots = pick(choices),
      intro = box();
    intro.append(
      el('strong', '', '使用配对命令关联私聊'),
      note('把一次性命令发给所选机器人，再回到工作台核对账号。配对后可单独登记个人目录。'),
    );
    if (choices.length)
      intro.append(
        field('选择机器人', bots),
        action(
          '生成配对命令',
          async () => {
            await api('/continuity/pairings', { account: bots.value });
            await redraw();
          },
          'primary',
        ),
      );
    else {
      const setup = el('a', 'button-link', '先接入机器人 ↗');
      setup.href = '/setup';
      intro.append(setup);
    }
    content.append(intro);
    for (const c of state.challenges) {
      const panel = box();
      if (!c.proof) {
        const command = '/tab work pair ' + c.id;
        panel.append(
          el('strong', '', botName(c.account) + ' · 10 分钟内有效'),
          el('code', 'continuity-code', command),
          action('复制命令', async () => {
            if (!navigator.clipboard) throw Error('请选中上面的命令并复制。');
            await navigator.clipboard.writeText(command);
          }),
          action('检查私聊验证', redraw),
        );
      } else {
        const { sender, conversation } = c.proof;
        panel.append(
          el('strong', '', botName(c.account) + ' · 请核对本人身份'),
          note(privateChat({ route: c.proof })),
          action(
            '确认关联',
            async () => {
              await api('/continuity/pairings/' + c.id + '/confirm', { sender, conversation });
              tab = selected ? '当前任务' : '关联私聊';
              await redraw();
            },
            'primary',
          ),
        );
      }
      content.append(panel);
    }
    for (const link of state.links) {
      const panel = box();
      const enabled = check('允许此私聊查找个人目录中新建的任务', !!link.personal),
        approval = check('允许验证其他本人私聊，并批准本目录的单项申请', !!link.personal?.approve);
      const workspace = el('input');
      workspace.setAttribute('list', 'work-dirs');
      workspace.value = link.personal?.workspace || state.workspaces[current().defaultWorkspace];
      const choices = el('div');
      choices.append(
        field('个人目录', workspace),
        approval.l,
        note(
          '仅限本人独用的目录。此私聊可查找今后新建的工作台任务，旧任务保持原权限。验证权允许为另一私聊批准本目录的旧任务。',
        ),
      );
      choices.hidden = !enabled.input.checked;
      enabled.input.onchange = () => {
        choices.hidden = !enabled.input.checked;
      };
      const save = action(
        '保存接续设置',
        async () => {
          const dir = enabled.input.checked ? workspace.value.trim() : null;
          if (dir === '') throw Error('请填写个人工作目录');
          const change = link.personal && dir !== link.personal.workspace;
          const details = [
            label(link),
            dir ? '个人目录 · ' + dir : '关闭本人入口',
            dir && approval.input.checked ? '此私聊可批准其他本人入口访问单个任务。' : '',
            change ? '更改目录或关闭会撤销原个人策略下的接续权限。' : '',
          ]
            .filter(Boolean)
            .join('\n');
          if (
            !(await confirmChange('保存接续设置', details + '\n已核对本人身份和范围，确认保存？'))
          )
            return;
          await api('/continuity/links/' + link.id + '/policy', {
            workspace: dir,
            approve: !!dir && approval.input.checked,
            version: link.personal?.version ?? null,
          });
          await redraw();
        },
        'primary',
      );
      panel.append(
        el('strong', '', label(link)),
        note('已验证 · 私聊尾号 ' + link.route.conversation.slice(-6)),
        enabled.l,
        choices,
        save,
        action('解除关联', async () => {
          if (
            !(await confirmChange(
              '解除关联',
              '解除该私聊及其全部新增接续授权？已有的原聊天绑定会保留。',
            ))
          )
            return;
          await api('/continuity/links/' + link.id + '/revoke', {});
          await redraw();
        }),
      );
      content.append(panel);
    }
  }
  async function pending(state, seq) {
    content.append(
      note(
        '只批准本人发起的申请。请通过独立渠道核对申请人和对照短语。授权仅限选中的节点，可查看和补充，不推送。',
      ),
      action('刷新申请', redraw),
    );
    if (!state.requests.length)
      content.append(
        note('暂无待验证申请。在机器人私聊中发送「接管 任务名」并点「申请关联」即可发起。'),
      );
    for (const v of state.requests) {
      const panel = box(),
        r = v.route;
      const targets = await api('/continuity/requests/' + v.id);
      if (seq !== generation) return;
      const { filter, list } = taskPicker(targets);
      const decide = (accept) => async () => {
        const key = accept ? list.value : undefined;
        if (accept && !key) throw Error('请先核对并选择一个任务。');
        const desc = accept ? '仅批准「' + list.selectedOptions[0].text + '」' : '拒绝此申请';
        const detail = [desc, privateChat(v), '已核对 ' + v.phrase + ' ？'].join('\n');
        if (!(await confirmChange(accept ? '批准申请' : '拒绝申请', detail))) return;
        await api('/continuity/requests/' + v.id + '/decision', {
          key,
          sender: r.sender,
          conversation: r.conversation,
          phrase: v.phrase,
        });
        await redraw();
      };
      panel.append(
        el('strong', '', label(v)),
        note(
          '私聊尾号 ' +
            r.conversation.slice(-6) +
            '\n' +
            new Date(v.at).toLocaleString('zh-CN') +
            ' 发起 · ' +
            new Date(v.expires).toLocaleTimeString('zh-CN') +
            ' 失效',
        ),
        el('code', 'continuity-code', '核对短语 · ' + v.phrase),
        note('申请人描述 · ' + v.query.slice(0, 160)),
        field('筛选', filter),
        field('指定任务', list),
        action('仅批准此任务', decide(true), 'primary'),
        action('拒绝', decide(false)),
      );
      content.append(panel);
    }
  }
  const names = {
    send: '补充要求',
    child: '拆分子任务',
    report: '回传成果',
    approve: '审批与回答',
    settings: '设置与换 Agent',
    control: '暂停、恢复和取消',
  };
  const scopes = { node: '仅此节点', branch: '当前分支', tree: '整棵任务树' };
  function renderLocations(panel, grant, link) {
    const bot = current().channels.find((c) => c.id === link?.route.account);
    const lines = entryRows(grant, bot?.type, selected.title, bot?.connection?.state === 'ready');
    const list = el('ul', 'continuity-locations');
    for (const { name, status, hint } of lines) {
      const row = el('li');
      row.append(el('span', '', name), el('strong', '', status));
      if (hint) row.append(el('small', '', hint));
      list.append(row);
    }
    panel.append(list);
  }
  async function task(state, seq) {
    if (!selected) {
      content.append(note('请先选择需要接续的任务。'));
      return;
    }
    const path = '/task-nodes/' + selected.key + '/entries';
    const data = await api(path);
    if (seq !== generation) return;
    const s = current().sessions.find((s) => s.id === selected.sid);
    content.append(el('h3', '', selected.title));
    if (data.private) {
      content.append(note('当前任务及其下级仅在工作台可见，无法通过机器人接续。'));
      return;
    }
    content.append(
      note(
        data.original
          ? '保留原聊天入口。群任务不能转发到个人私聊。'
          : '在已授权的聊天中通过机器人继续任务。换设备后，用同一账号打开原聊天即可，无需重新关联。',
      ),
    );
    const owners = state.links.filter(
      (l) => data.personal.includes(l.id) && !data.entries.some((g) => g.link === l.id),
    );
    const count = data.entries.reduce(
      (n, g) =>
        n +
        (g.input === 'unavailable' || g.input === 'discover' ? 0 : 1 + (g.locations?.length ?? 0)),
      0,
    );
    if (data.entries.length) {
      const head = el('div', 'continuity-heading');
      head.append(el('strong', '', '已接入 ' + count + ' 个聊天入口'), action('刷新状态', redraw));
      content.append(head);
    }
    if (owners.length)
      content.append(
        note('可由本人查找 · ' + owners.map(label).join('、') + '。确认接手后开放所选节点。'),
      );
    for (const g of data.entries) {
      const panel = box(),
        link = state.links.find((l) => l.id === g.link);
      const delivery = state.deliveries.find((d) => d.grant === g.id);

      const revoke = (exclude) => async () => {
        const warning = g.locations?.length ? '关联的话题和群聊也将停止接续。' : '';
        const title = exclude ? '取消本分支的接续权限' : '撤销该私聊的整项授权';
        if (!(await confirmChange(title, title + '？' + warning))) return;
        await api('/continuity/entries/' + g.id + '/revoke', { version: g.version, exclude });
        await redraw();
      };
      panel.append(el('strong', '', link ? label(link) : '入口失效'));
      renderLocations(panel, g, link);
      panel.append(
        note(
          scopes[g.scope] +
            (g.future ? ' · 含未来节点' : '') +
            '\n' +
            ['查看', ...g.rights.map((v) => names[v])].join(' · ') +
            '\n' +
            (delivery
              ? '最近通知 · ' + deliveryLabels[delivery.state]
              : g.notify
                ? '通知已启用'
                : '不推送通知'),
        ),
        action('撤销授权', revoke()),
      );
      if (g.anchor !== selected.sid) panel.append(action('仅移除此分支', revoke(selected.sid)));
      content.append(panel);
    }
    if (!data.eligible) {
      content.append(note('当前任务未开放新增私聊。请核对原始来源、会话状态和配对账号。'));
      return;
    }
    const available = state.links.filter(
      (l) =>
        !data.entries.some((g) => g.link === l.id) &&
        !(s?.route.account === l.route.account && s?.route.conversation === l.route.conversation),
    );
    if (!available.length) {
      content.append(
        action('关联其他私聊', async () => {
          tab = '关联私聊';
          await draw();
        }),
      );
      return;
    }
    const panel = box(),
      link = pick(available.map((l) => [l.id, label(l)])),
      scope = pick(Object.entries(scopes)),
      mode = pick([
        ['discover', '允许本人在私聊查找'],
        ['active', '立即接入私聊'],
      ]);
    scope.value = 'node';
    const rights = Object.entries(names).map(([id, name]) => [id, check(name, id === 'send')]);
    const future = check('包含同目录下未来的子任务', false),
      notify = check('接手后推送待办和进展提醒', false);
    const options = el('div', 'continuity-options');
    options.append(...rights.map(([, c]) => c.l));
    const adjust = () => {
      future.input.disabled = scope.value === 'node';
      const child = rights.find(([k]) => k === 'child')[1].input;
      child.disabled = future.input.disabled || !future.input.checked;
    };
    scope.onchange = adjust;
    future.input.onchange = adjust;
    adjust();
    panel.append(
      field('授权给', link),
      field('可见方式', mode),
      field('接管范围', scope),
      future.l,
      el('strong', '', '接手后允许的操作'),
      options,
      notify.l,
    );
    panel.append(
      action(
        '预览授权范围',
        async () => {
          const input = {
            link: link.value,
            scope: scope.value,
            future: scope.value !== 'node' && future.input.checked,
            discover: mode.value === 'discover',
            notify: notify.input.checked,
            rights: rights
              .filter(([, c]) => c.input.checked && !c.input.disabled)
              .map(([id]) => id),
          };
          const preview = await api(path + '/preview', input);
          if (generation !== seq) return;
          panel.replaceChildren(
            el('strong', '', link.selectedOptions[0].text),
            note(
              mode.selectedOptions[0].text +
                ' · ' +
                scopes[input.scope] +
                ' · ' +
                preview.targets.length +
                ' 个节点' +
                (input.future ? '，含未来下级' : '') +
                '\n' +
                ['查看', ...input.rights.map((r) => names[r])].join(' · ') +
                '\n' +
                preview.disclosure,
            ),
            note(preview.targets.map((k) => '· ' + k.title).join('\n')),
            note(
              preview.skipped
                ? '已跳过 ' + preview.skipped + ' 个不可用或不同目录的节点。'
                : '仅授权本人私聊。已有原生上下文和共享目录可能包含相关任务资料。',
            ),
            action('返回修改', draw),
            action(
              '确认授权',
              async () => {
                await api(path, { token: preview.token });
                await redraw();
              },
              'primary',
            ),
          );
        },
        'primary',
      ),
    );
    content.append(panel);
  }
  function activity(state) {
    const latest = state.activity.find((a) => a.actor !== '工作台');
    if (latest) {
      seen = latest.id;
      try {
        localStorage.setItem(seenKey, seen);
      } catch {}
      updateLaunch(state);
    }
    content.append(note('按时间显示工作台和聊天中的操作，点击可回到原会话。'));
    for (const a of state.activity) {
      const session = current().sessions.find((s) => s.id === a.sid);
      if (!session) continue;
      const row = button(
        '',
        () => {
          dialog.close();
          selectSession(a.sid, session.taskId, { tab: 'conversation' });
        },
        'continuity-event',
      );
      row.append(
        el('strong', '', session.title || '未命名任务'),
        note(
          (platforms[a.actor] || a.actor) +
            ' · ' +
            new Date(a.at).toLocaleString('zh-CN') +
            '\n' +
            a.summary,
        ),
      );
      content.append(row);
    }
    if (!state.activity.length) content.append(note('还没有接续记录。'));
  }
  async function draw() {
    const seq = ++generation,
      state = current()?.continuity;
    error.textContent = '';
    tabs.replaceChildren();
    content.replaceChildren();
    dialog.scrollTop = 0;
    if (!state) {
      error.textContent = '服务尚未加载，请先完成工作台认证。';
      return;
    }
    proof = verificationState(state);
    for (const name of ['当前任务', '关联私聊', '待验证', '接续动态']) {
      const b = button(name, () => {
        tab = name;
        void draw();
      });
      b.setAttribute('aria-pressed', String(tab === name));
      tabs.append(b);
    }
    try {
      if (tab === '当前任务') await task(state, seq);
      else if (tab === '关联私聊') pairing(state);
      else if (tab === '待验证') await pending(state, seq);
      else activity(state);
    } catch (e) {
      if (seq === generation) error.textContent = e.message;
    }
  }
  return { update, open };
}
