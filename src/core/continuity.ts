import type { LarkTaskBindings } from './lark-task-bindings.js';
import {
  clues,
  clearMatch,
  normalize,
  wantsTakeover,
  intent,
  ordinal,
  privateInput,
  rank,
} from './chat-takeover.js';
import type { Manager } from './manager.js';
import {
  agentKind,
  routeKey,
  type Incoming,
  type Route,
  type ManagementButton,
  type Channel,
} from './types.js';
import { sameChat } from './virtual-sessions.js';
import { type TaskJob, type TaskRecord } from './task-model.js';
import { agentSettingsSchema } from './session-settings.js';
import {
  type Verification,
  type Focus,
  type Node,
  type Snapshot,
  type Grant,
  type Card,
  type Ticket,
  type Offer,
  type Choice,
  answersSchema,
  lifetime,
} from './continuity/types.js';
import { under, permits, requireRight, affectedNodes, find } from './continuity/tree.js';
import { hash, code, endpoint, fingerprint, ContinuityTickets } from './continuity/tickets.js';
import {
  button,
  card,
  title,
  path,
  status,
  short,
  description,
  nodeCard,
  claimCard,
  directoryCard,
  requestsCard,
  offerCard,
  controlCard,
} from './continuity/cards.js';
import { ContinuityAccess } from './continuity/access.js';
import { ContinuityNotifier } from './continuity/notifications.js';

export class TaskContinuity {
  private readonly store;
  readonly larkBindings: LarkTaskBindings;

  private readonly access: ContinuityAccess;
  private readonly notifier: ContinuityNotifier;
  private readonly tickets: ContinuityTickets;
  private stopped = false;
  constructor(
    private m: Manager,
    private allowed: (r: Route) => boolean,
    private newRoot: (msg: Incoming, objective: string) => Promise<void>,
    deliver: (target: Incoming, card: Card) => Promise<void>,
    channel: (account: string) => Channel | undefined,
  ) {
    this.store = m.store;

    this.tickets = new ContinuityTickets(this.store.continuity);
    this.access = new ContinuityAccess(m, allowed, channel, deliver, {
      stopped: () => this.stopped,
      submit: (tree, n, msg, confirmed, binding) =>
        this.submit(tree, [n], msg, n, msg.text, confirmed, false, binding).text,
      notice: (...args) => this.notice(...args),
    });
    this.larkBindings = this.access.larkBindings;
    this.notifier = new ContinuityNotifier(
      this.store.continuity,
      this.access,
      () => m.interactions(),
      deliver,
    );
    this.access.prune();
  }
  state() {
    return this.access.state();
  }
  pair(raw: unknown) {
    return this.access.pair(raw);
  }
  confirm(id: string, raw: unknown) {
    return this.access.confirm(id, raw);
  }
  entries(key: string) {
    return this.access.entries(key);
  }
  preview(key: string, raw: unknown) {
    return this.access.preview(key, raw);
  }
  grant(key: string, raw: unknown) {
    return this.access.grant(key, raw);
  }
  checkLink(id: string) {
    return this.access.checkLink(id);
  }
  discover(sid: string, link: string) {
    return this.access.discover(sid, link);
  }
  revoke(id: string, raw: unknown) {
    return this.access.revoke(id, raw);
  }
  unlink(id: string) {
    return this.access.unlink(id);
  }
  record(sid: string, actor: string, summary: string) {
    return this.access.record(sid, actor, summary);
  }
  notice(sid: string, text: string, request?: string, only?: string, once?: string) {
    return this.notifier.notice(sid, text, request, only, once);
  }
  kick() {
    return this.notifier.kick();
  }

  close() {
    this.stopped = true;
    return this.notifier.close();
  }
  authorizedJob(sid: string, entry: NonNullable<TaskJob['entry']>) {
    return this.access.authorizedJob(sid, entry);
  }
  stamp(t: TaskRecord, mode?: 'manual' | 'private' | 'personal') {
    return this.access.stamp(t, mode);
  }
  policy(id: string, raw: unknown) {
    return this.access.policy(id, raw);
  }
  enroll(route: Route, workspace: string) {
    return this.access.enroll(route, workspace);
  }
  invitationOptions() {
    return this.access.invitationOptions();
  }
  invite(raw: unknown) {
    return this.access.invite(raw);
  }
  revokeInvitation(id: string) {
    return this.access.revokeInvitation(id);
  }
  targets(id: string) {
    return this.access.targets(id);
  }
  decide(id: string, raw: unknown, by = '工作台') {
    return this.access.decide(id, raw, by);
  }
  private show(rows: Node[], n: Node, tree: Snapshot, msg: Incoming, page = 1) {
    if (n.grant && !n.grant.active)
      return claimCard(
        rows,
        n,
        tree,
        msg,
        page,
        this.tickets.action(tree, msg, n, '确认接手', 'claim'),
      );
    const parent = rows.find((k) => k.s.id === n.parent);
    const latest = this.store.latestEvent(n.s.id, 'response');
    const pending = this.m.interactions().filter((r) => r.sessionId === n.s.id);
    const waitingForParent =
      parent?.t?.deferred &&
      n.t?.state === 'review' &&
      this.store
        .taskJobs('pending')
        .some(
          (j) => j.parentReport?.sessionId === n.s.id && j.parentReport?.version === n.t?.revision,
        );

    const report =
      n.t?.parentId && (n.t.result || n.t.progress) && permits(n, 'report') && !waitingForParent
        ? this.tickets.action(
            tree,
            msg,
            n,
            n.t.result ? '交给上级验收 v' + n.t.revision : '汇报进度',
            'report',
          )
        : undefined;
    const startParent =
      waitingForParent && permits(parent, 'send')
        ? this.tickets.action(
            tree,
            msg,
            parent,
            '启动上级并核验',
            'send',
            '请核验已回传的子任务成果',
          )
        : undefined;
    const f = privateInput(msg) && permits(n, 'send') ? this.access.focus(msg) : undefined;
    const result = nodeCard(rows, n, msg, page, {
      latest,
      pending: pending.length,
      report,
      startParent,
      focused: f?.sid === n.s.id && f.expires > Date.now(),
    });
    this.store.continuity.save('cursor', hash([endpoint(msg.route), n.s.id]), {
      at: Date.now(),
      event: this.store.lastEventId(n.s.id),
    });

    return result;
  }
  private directory(rows: Node[], op: string, args: string[], msg: Incoming) {
    const waiting = new Set(this.m.interactions().map((r) => r.sessionId));
    const linked =
      privateInput(msg) && this.access.links().some((l) => sameChat(l.route, msg.route));
    return directoryCard(rows, op, args, msg, waiting, linked, (sid) => {
      const cursor = this.store.continuity.get<{ event: number }>(
        'cursor',
        hash([endpoint(msg.route), sid]),
      );
      return !!cursor && cursor.event < this.store.lastEventId(sid);
    });
  }
  private async settings(
    tree: Snapshot,
    n: Node,
    msg: Incoming,
    id: string,
    op: string,
    text: string,
  ) {
    requireRight(n, 'settings');
    const sid = n.s.id;
    if (op === 'settings') {
      const stage = this.m.relay.view(sid).stages.find((s) => s.state === 'preparing');
      if (stage) {
        const report = stage.report,
          buttons = [this.tickets.action(tree, msg, n, '取消接力', 'cancel-relay', stage.id)];
        if (report?.state === 'ready' && !stage.stale)
          buttons.unshift(
            this.tickets.action(
              tree,
              msg,
              n,
              report.quality === 'generated' ? '确认接力' : '接受事实版报告并接力',
              'confirm-relay',
              JSON.stringify([stage.id, report.quality !== 'generated']),
            ),
          );
        return card(
          [
            title(n) + ' → ' + stage.agent,
            '新阶段将使用独立上下文 · ' + stage.approval.label,
            stage.stale ? '预览已过期，请取消重建' : (report?.state ?? '正在准备'),
            report?.body?.summary,
            report?.warning,
          ]
            .filter(Boolean)
            .join('\n'),
          ...buttons,
          button('刷新预览', 'settings ' + id),
        );
      }
      return card(
        title(n) +
          ' · ' +
          n.s.agent +
          ' · ' +
          (n.s.settings?.model ?? '默认模型') +
          '\n准备接力 /tab work relay ' +
          id +
          ' claude\n可在 Agent 后追加模型和思考档位。确认后等待新输入。',
        button('模型与思考', 'models ' + id),
        ...this.m
          .agentCatalog()
          .filter((a) => a.id !== n.s.agent)
          .map((a) => button('准备接力 · ' + a.name, 'relay ' + id + ' ' + a.id)),
        button('返回任务', 'open ' + id),
      );
    }
    if (op === 'models') {
      await this.m.settings.load(sid);
      const again = this.access.visible(this.access.tree(), msg).find((k) => k.s.id === sid);
      if (!again || !permits(again, 'settings') || again.s.currentStageId !== n.s.currentStageId)
        throw Error('入口或执行者已变化。');
      const models = this.m.settings.snapshot(sid).models;
      return card(
        models.length
          ? models
              .slice(0, 40)
              .map((m) => m.id + ' ' + m.efforts.map((e) => e.id).join('/'))
              .join('\n') +
              '\n/tab work model ' +
              id +
              ' 模型ID [思考档位]'
          : '该 Agent 未提供可用模型。',
        button('执行设置', 'settings ' + id),
      );
    }
    const [agentOrModel, modelOrEffort, effort] = text.split(/\s+/);
    if (op === 'model') {
      const model = this.m.settings.snapshot(sid).models.find((v) => v.id === agentOrModel);
      if (!model) throw Error('请先读取模型列表并选择有效模型。');
      const data = agentSettingsSchema.parse({
        model: model.id,
        provider: model.provider,
        effort: modelOrEffort || model.defaultEffort,
      });
      return card(
        '修改「' + title(n) + '」下一轮设置 · ' + text,
        this.tickets.action(tree, msg, n, '保存设置', 'model', JSON.stringify(data)),
      );
    }
    const agent = agentKind(agentOrModel ?? '');
    await this.m.relay.prepare(sid, {
      agent,
      key: hash([msg.route, msg.id]),
      settings: modelOrEffort ? { model: modelOrEffort, effort } : undefined,
    });
    this.record(sid, msg.route.platform, '准备接力至 ' + agent);
    return card('已准备接力，请核对阶段报告和目标权限。', button('查看预览', 'settings ' + id));
  }
  private requests(tree: Snapshot, n: Node, msg: Incoming, id: string) {
    requireRight(n, 'approve');
    const requests = this.m
      .interactions()
      .filter((r) => r.sessionId === n.s.id && (!n.grant || r.createdAt >= n.grant.since));
    const r = requests[0],
      buttons: ManagementButton[] = [];
    if (r?.kind === 'approval') {
      for (const [op, label] of [
        ['allow', '允许一次'],
        ['deny', '拒绝'],
      ] as const) {
        if (!r.approvalOptions || r.approvalOptions.some((v) => v.id === op))
          buttons.push(this.tickets.action(tree, msg, n, label, op, r.id));
      }
    }
    return requestsCard(n, id, requests, buttons);
  }
  private async execute(token: string, tree: Snapshot, rows: Node[], msg: Incoming) {
    const a = this.store.continuity.get<Ticket>('ticket', token);
    if (!a || a.actor !== routeKey(msg.route) || a.expires < Date.now())
      throw Error('操作已过期或已处理，请重新打开任务。');
    const n = find(rows, a.sid),
      { op, data } = a,
      sid = n.s.id,
      g = n.grant;
    if (fingerprint(tree, n, op) !== a.fingerprint) {
      if (op === 'draft' || op === 'send' || op === 'send-once') {
        this.store.continuity.delete('ticket', token);
        return this.recheck(tree, msg, n, data);
      }
      throw Error('任务或权限已更新，请重新查看后操作。');
    }
    this.store.continuity.delete('ticket', token);
    let summary = '',
      target = sid;
    if (op === 'branch') {
      const [future, digest] = JSON.parse(data);
      return this.scope(tree, n, rows, msg, future, digest);
    }
    if (op === 'draft') {
      const result = this.submit(tree, rows, msg, n, data);
      if (this.access.focus(msg)?.sid === sid) this.startFocus(msg, n);
      return result;
    }
    if (op === 'remove' && g && (g.personal || g.requested)) {
      this.revoke(g.id, { version: g.version });
      return card('本次接续已移除，工作台和其他入口仍可使用。', button('我的任务', ''));
    }
    if (op === 'notify' && g && (g.personal || g.requested)) {
      this.store.continuity.save('grant', g.id, {
        ...g,
        notify: !g.notify,
        version: g.version + 1,
      });
      summary = g.notify ? '已关闭主动通知' : '已开启进展和获准的待办提醒';
    } else if (op === 'claim') {
      if (!g || g.active) throw Error('请重新打开目录。');
      this.store.continuity.save('grant', g.id, {
        ...g,
        active: g.anchor === sid,
        activeRoots: [...(g.activeRoots ?? []), sid],
        version: g.version + 1,
      });
      summary = '已接手，工作台仍可继续操作';
    } else if (op === 'send' || op === 'send-once') {
      return this.submit(tree, rows, msg, n, data, true, op === 'send-once');
    } else if (op === 'child') {
      requireRight(n, 'child');
      affectedNodes(tree, n, rows);
      if (g && !g.future) throw Error('该入口不含未来下级，请在工作台调整范围。');
      const input = JSON.parse(data);
      this.m.tasks.adoptSession(sid);
      const child = await this.m.tasks.createChild(sid, { ...input, key: token, start: false });
      if (!child.sessionId) throw Error('节点尚未就绪。');
      target = child.sessionId;
      summary = '已在「' + title(n) + '」下创建「' + child.title + '」，等待首条要求';
    } else if (op === 'report') {
      requireRight(n, 'report');
      if (!n.t?.parentId || !n.s.taskId) throw Error('没有可回传的父任务。');
      if (n.s.status === 'running' || this.m.relay.locked(sid)) throw Error('请等待本轮结束。');
      this.m.tasks.sendReport(sid);
      summary = '已登记回传 · ' + status(n);
    } else if (op === 'allow' || op === 'deny') {
      requireRight(n, 'approve');
      const r = this.m
        .interactions()
        .find((r) => r.sessionId === sid && r.id === data && r.kind === 'approval');
      if (!r || (r.approvalOptions && !r.approvalOptions.some((v) => v.id === op)))
        throw Error('请求已处理、已过期或操作不可用。');
      this.m.answer(sid, data, { allow: op === 'allow' });
      summary = op === 'allow' ? '已允许一次' : '已拒绝';
    } else if (['pause', 'resume', 'cancel'].includes(op)) {
      requireRight(n, 'control');
      affectedNodes(tree, n, rows, true);
      if (!n.s.taskId) throw Error('此节点未启用编排。');
      if (op === 'pause') this.m.tasks.pause(n.s.taskId);
      if (op === 'resume') this.m.tasks.resume(n.s.taskId);
      if (op === 'cancel') this.m.tasks.cancel(n.s.taskId);
      summary = '已提交任务操作 · ' + op;
    } else {
      requireRight(n, 'settings');
      if (op === 'model') {
        const { queued } = this.m.settings.save(
          sid,
          agentSettingsSchema.parse(JSON.parse(data)),
          n.s.settingsRevision ?? 0,
        );
        summary = queued ? '模型设置已排队，下一轮生效' : '已保存模型设置';
      } else if (op === 'confirm-relay') {
        const [stage, facts] = JSON.parse(data);
        await this.m.relay.confirm(sid, stage, facts);
        summary = '已确认 Agent 接力';
      } else if (op === 'cancel-relay') {
        this.m.relay.cancel(sid, data);
        summary = '已取消 Agent 接力';
      } else throw Error('操作不可用');
    }
    this.record(target, msg.route.platform, summary);
    return card(summary, button('打开任务', 'open ' + target), button('我的任务', ''));
  }
  private submit(
    tree: Snapshot,
    rows: Node[],
    msg: Incoming,
    n: Node,
    text: string,
    confirmed = false,
    once = false,
    binding?: string,
  ) {
    requireRight(n, 'send');
    const impact = affectedNodes(tree, n, rows);
    if (impact.length && !confirmed)
      return card(
        '追加工作会重新打开以下节点并使当前结论失效\n' +
          impact.map(title).join(' / ') +
          '\n' +
          text.slice(0, 320),
        this.tickets.action(tree, msg, n, '确认追加', once ? 'send-once' : 'send', text),
      );
    if (n.grant && this.m.relay.locked(n.s.id))
      throw Error('正在交接执行者，请稍后确认目标阶段再提交。');
    const key = hash([msg.route.platform, msg.route.account, msg.id]);
    this.m.submit(
      n.s.id,
      text,
      key,
      n.grant
        ? {
            id: n.grant.id,
            version: n.grant.version,
            stage: n.s.currentStageId ?? null,
            ...(once ? { once: true } : {}),
            ...(binding ? { binding, sender: msg.route.sender } : {}),
          }
        : undefined,
    );
    const pending = this.store
      .taskJobs()
      .filter((j) => j.taskId === n.s.taskId && j.state === 'pending');
    const summary =
      '已提交给「' +
      title(n) +
      '」' +
      (n.s.taskId ? ' · 已排队，前方 ' + Math.max(0, pending.length - 1) + ' 条' : '') +
      (this.m.interactions().some((r) => r.sessionId === n.s.id)
        ? '。仍需单独处理审批或提问。'
        : '');
    this.record(n.s.id, msg.route.platform, summary);
    return card(
      summary + (once ? ' · 仅本次完成通知' : ''),
      button('查看任务', 'open ' + n.s.id),
      ...(this.access.focus(msg)?.sid === n.s.id ? [button('退出连续对话', 'exit')] : []),
    );
  }
  private enrollment(msg: Incoming, tree: Snapshot, status: boolean) {
    const invited = this.access.invitedNode(tree, msg);
    if (invited)
      return this.present(msg, code(), {
        actor: routeKey(msg.route),
        expires: Math.min(invited.invitation!.expires, Date.now() + 300000),
        query: '',
        draft: '',
        roots: false,
        recent: false,
        page: 0,
        selected: invited.s.id,
        matches: [{ sid: invited.s.id, version: fingerprint(tree, invited, 'claim') }],
      });
    const v = this.access.currentVerification(msg);
    if (v?.state === 'pending') return this.access.waiting(v, '刚刚检查过，管理员还没有批准');
    if (v?.state === 'approved') return this.lookup(msg, v.query, v);
    if (status && v?.state === 'denied') return card('申请未获批准，没有接手任何任务。');
    if (this.access.links().some((l) => sameChat(l.route, msg.route))) {
      if (!status && msg.route.platform === 'lark' && !msg.route.thread) {
        return this.lookup(msg, '工作台', undefined, 'web').then((view) => ({
          ...view,
          text: '此私聊已关联工作台。\n' + view.text,
        }));
      }
      return card(
        '此私聊已关联工作台。发送“接管 任务名称”即可查找有权限的任务。',
        button('我的任务', 'list'),
        button('查找工作台任务', 'takeover'),
      );
    }
    return card(
      [
        status ? '当前没有有效申请。过期后可重新发送接管请求。' : '此私聊还没有关联工作台。',
        '请发送“接管 任务名”，例如“接管 A 型开发”，再点「申请关联」。',
        '已有飞书私聊也可由管理员在「聊天接续 → 关联私聊」准备单任务邀请。准备好后，在这里发“关联工作台”。',
      ].join('\n'),
      button('检查邀请', 'link'),
    );
  }
  private offer(msg: Incoming, key: string) {
    const a = this.store.continuity.get<Offer>('offer', key);
    if (!a || a.actor !== routeKey(msg.route) || a.expires <= Date.now())
      throw Error('查找已过期或已取消，请重新描述要接手的任务。');
    if (a.flow && !a.receipt && this.choice(msg)?.id !== key)
      throw Error('这张选择卡已失效。请使用最新一张，或发“我的任务”重新选择。');
    return a;
  }
  private async lookup(
    msg: Incoming,
    query: string,
    approved?: Verification,
    flow?: Offer['flow'],
  ) {
    if (query.length > 2000) throw Error('请把任务描述缩短到 2000 字以内。');
    const q = clues(query);
    const tree = this.access.tree(),
      rows = this.access.candidates(tree, msg, this.access.visible(tree, msg));
    const search = this.access.searchable(rows);
    const ids = approved ? [approved.sid!] : await rank(search, this.store, q);
    if (!this.allowed(msg.route) || this.stopped) throw Error('入口已失效。');
    const directory = flow === 'list' || flow === 'web';
    const indexed = new Map(rows.map((n) => [n.s.id, n]));
    const roots = new Set(ids);
    const matches = ids
      .filter((sid) => !directory || !roots.has(indexed.get(sid)?.parent ?? ''))
      .map((sid) => {
        const n = indexed.get(sid);
        if (!n || (approved && n.grant?.id !== approved.grant))
          throw Error('授权已失效，请重新核对。');
        return { sid, version: fingerprint(tree, n, 'claim') };
      });
    const a: Offer = {
      actor: routeKey(msg.route),
      expires: Date.now() + 300000,
      query,
      draft: q.draft,
      flow,
      roots: q.roots,
      recent: q.recent,
      matches,
      page: 0,
    };
    const only = matches.length === 1 ? matches[0]!.sid : undefined;
    const direct = !!(
      only &&
      flow === 'find' &&
      wantsTakeover(query) &&
      clearMatch(
        search.find((x) => x.key === only)!,
        q,
      )
    );
    if (
      only &&
      (direct ||
        approved ||
        q.draft ||
        (!flow && q.terms) ||
        (!directory && indexed.get(only)?.invitation))
    )
      a.selected = only;
    if (approved) a.roots = false;
    return this.present(msg, code(), a, direct);
  }
  private present(msg: Incoming, id: string, a: Offer, decided = false) {
    const tree = this.access.tree(),
      rows = this.access.candidates(tree, msg, this.access.visible(tree, msg));
    // Pending confirmations must never send a bare “确认” or “1” to the
    // previous focus or to the bot's original conversation.
    const actor = hash(routeKey(msg.route));
    const choice: Choice = { expires: Date.now() + lifetime, id };
    const f = this.access.focus(msg);
    // Reading a directory does not change the destination of an existing conversation.
    if (f && !f.guard && (!a.flow || (a.flow === 'find' && wantsTakeover(a.query))))
      this.store.continuity.save('focus', actor, { ...f, guard: true });
    const indexed = new Map(rows.map((n) => [n.s.id, n]));
    const candidates = a.matches.filter((m) => !a.roots || !indexed.get(m.sid)?.parent);
    const options = candidates.slice(a.page * 3, a.page * 3 + 3);
    const cancel = button('取消', 'dismiss ' + id);
    const linked = this.access.links().some((l) => sameChat(l.route, msg.route));
    const request = button(linked ? '申请接续' : '申请关联', 'request ' + id);
    const today = button('扩大到今天', 'today ' + id);
    this.store.continuity.save('choosing', actor, choice);
    this.store.continuity.save('offer', id, a);
    if (!candidates.length) {
      const invite = rows.find((n) => n.invitation);
      if (invite)
        return card(
          '没有匹配到可接手的任务。你还有一份工作台邀请，可先核对邀请中的任务。',
          button('查看邀请', 'link'),
          ...(a.recent ? [today] : []),
          cancel,
        );
      const pending = this.access.currentVerification(msg);
      if (pending?.state === 'pending')
        return this.access.waiting(pending, '已有一项申请等待管理员确认');
      const message = linked
        ? '没有匹配到可接续的任务。可以改用标题或目标关键词，也可以申请单项接续。'
        : '此私聊还没有关联工作台。\n点「申请关联」后，由管理员核对身份并指定一项任务。批准前不会启动任务或展示内容。';
      return card(
        message,
        ...(linked && a.recent ? [today] : []),
        { ...request, group: 'urgent' },
        ...(!linked && a.recent ? [today] : []),
        button('换个说法', 'hint'),
        cancel,
      );
    }
    if (a.selected) {
      const n = indexed.get(a.selected),
        match = candidates.find((x) => x.sid === a.selected);
      if (!n || !match || fingerprint(tree, n, 'claim') !== match.version)
        throw Error('任务状态或权限已更新，请重新查找。');
      const g = n.grant;
      // Never silently claim invitations, activate branch permissions or turn on notifications.
      const direct =
        !n.invitation &&
        (!g ||
          (g.rights.includes('send') &&
            (g.active || (g.scope === 'node' && !g.future && !g.notify && g.rights.length === 1))));
      if (a.flow && decided && direct && !a.draft) {
        a.continuous = true;
        this.store.continuity.save('offer', id, a);
        return this.take(msg, id);
      }
      a.continuous = !a.draft && (!g || g.rights.includes('send'));
      this.store.continuity.save('offer', id, a);
      return offerCard(rows, n, id, a, cancel);
    }
    const heading = a.fromParent
      ? '选择要继续的子任务'
      : a.flow === 'list'
        ? '我的任务'
        : a.flow === 'web'
          ? '可接管的工作台任务'
          : candidates.length > 1 && a.flow
            ? '找到多项任务，你想继续哪一项？'
            : '请选择要接手的任务';
    const actions: ManagementButton[] = [],
      lines = [heading + ' · ' + (a.page + 1) + '/' + Math.ceil(candidates.length / 3)];
    const positions: number[] = [];
    for (const match of options) {
      const n = indexed.get(match.sid);
      if (!n || fingerprint(tree, n, 'claim') !== match.version) {
        lines.push('状态已变化，请重新查找。');
        continue;
      }
      const pos = a.matches.indexOf(match);
      const label = path(rows, n);
      const number = positions.push(pos);
      if (a.flow) {
        const children = rows.filter((k) => k.parent === n.s.id && !k.invitation).length;
        const details = n.invitation
          ? '待确认关联'
          : n.grant && !n.grant.rights.includes('send')
            ? '只读'
            : status(n);
        const duplicate = options.some(
          (x) =>
            x.sid !== n.s.id && indexed.has(x.sid) && path(rows, indexed.get(x.sid)!) === label,
        );
        lines.push(
          number +
            '. ' +
            label +
            ' · ' +
            details +
            (children && !n.invitation ? ' · ' + children + ' 个子任务' : '') +
            '\n' +
            description(n) +
            (duplicate ? ' · ' + short(rows, n) : ''),
        );
      } else lines.push(label + ' · ' + description(n) + ' · ' + n.s.id.slice(0, 8));
      actions.push(
        button((a.flow ? number : n.s.id.slice(0, 8)) + ' · ' + title(n), 'pick ' + id + ' ' + pos),
      );
    }
    if (a.flow) {
      choice.positions = positions;
      choice.previous = a.page > 0;
      choice.more = (a.page + 1) * 3 < candidates.length;
      this.store.continuity.save('choosing', actor, choice);
      if (positions.length)
        lines.push(
          positions.length > 1 ? '点任务或回复序号，例如“第二个”。' : '点任务或回复“第一个”。',
        );
      if (
        !a.fromParent &&
        !a.roots &&
        a.flow === 'find' &&
        candidates.some((m) => !indexed.get(m.sid)?.parent) &&
        candidates.some((m) => indexed.get(m.sid)?.parent)
      )
        actions.push(button('只看主任务', 'roots ' + id));
    }
    if (a.page > 0) actions.push(button('上一页', 'previous ' + id));
    if ((a.page + 1) * 3 < candidates.length) actions.push(button('查看更多', 'more ' + id));
    if (!a.flow && !a.roots && !a.fromParent) actions.push(button('只看主任务', 'roots ' + id));
    if (a.recent) actions.push(today);
    if (a.fromParent)
      return card(lines.join('\n'), ...actions, button('返回上级', 'back ' + id), cancel);
    if (a.flow) return card(lines.join('\n'), ...actions, cancel);
    return card(lines.join('\n'), ...actions, button('换个说法', 'hint'), request, cancel);
  }
  private take(msg: Incoming, id: string) {
    return this.store.atomic(() => {
      const a = this.offer(msg, id),
        tree = this.access.tree();
      if (!a.selected) throw Error('请先选择一个候选。');
      const first = !a.receipt;
      if (!a.receipt) {
        const n = this.access
          .candidates(tree, msg, this.access.visible(tree, msg))
          .find((k) => k.s.id === a.selected);
        const match = a.matches.find((m) => m.sid === a.selected);
        if (!n || !match || match.version !== fingerprint(tree, n, 'claim'))
          throw Error('任务或权限已更新，请重新查找。');
        let g = n.grant;
        if (n.invitation) g = this.access.redeem(n, msg);
        else if (n.owner) g = this.access.grantNode(n, n.owner, false);
        if (g && !g.active) {
          g = {
            ...g,
            active: g.anchor === n.s.id,
            activeRoots: [...(g.activeRoots ?? []), n.s.id],
            version: g.version + 1,
            since: g.requested ? Date.now() : g.since,
          };
          this.store.continuity.save('grant', g.id, g);
        }
        a.receipt = { sid: n.s.id, grant: g?.id };
        this.store.continuity.save('offer', id, a);
        this.record(n.s.id, msg.route.platform, '已接手原会话，未启动执行');
        const f = this.access.focus(msg);
        if (f && f.sid !== n.s.id) this.leave(msg);
      }
      const rows = this.access.visible(tree, msg),
        n = find(rows, a.receipt.sid);
      if (n.grant?.id !== a.receipt.grant || (n.grant && !n.grant.active))
        throw Error('授权已变更。');
      if (first && a.continuous) this.startFocus(msg, n);
      const f = this.access.focus(msg);
      const active = f?.sid === n.s.id && f.expires > Date.now() && f.grant === n.grant?.id;
      if (a.continuous && active) {
        const key = short(rows, n);
        return card(
          [
            '已接手 · 当前对话 → ' + path(rows, n),
            '直接发送下一条要求即可。工作台也可继续操作。',
            ...(n.grant?.requested
              ? ['仅此任务 · 查看和补充' + (n.grant.notify ? ' · 已开启通知' : ' · 不主动推送')]
              : []),
            '15 分钟无输入后退出连续对话，任务会保留。',
          ].join('\n'),
          button('查看进展', 'open ' + key),
          ...(msg.route.platform === 'lark' &&
          !msg.route.thread &&
          n.s.route.platform === 'local' &&
          permits(n, 'send')
            ? [button('在新话题继续', 'topic ' + n.s.id)]
            : []),
          ...(msg.route.platform === 'lark' &&
          !msg.route.thread &&
          this.access.candidates(tree, msg, rows).some((k) => k.parent === n.s.id && !k.invitation)
            ? [button('查看子任务', 'subtasks ' + key)]
            : []),
          ...(n.grant?.personal && n.grant.scope === 'node'
            ? [button('接手当前分支', 'branch ' + key)]
            : []),
          button('退出连续对话', 'exit'),
        );
      }
      const result = this.show(rows, n, tree, msg);
      result.text = '已接手「' + title(n) + '」 · 工作台仍可继续操作\n' + result.text;
      if (!n.t?.progress && !n.t?.result) result.text += '\n暂无已保存的进度摘要。';
      if (a.draft && permits(n, 'send')) {
        result.text += '\n草稿尚未发送 · ' + a.draft;
        // Keep a single submission token on repeated confirmations.
        if (!a.compose) {
          a.compose =
            this.tickets.form(tree, msg, 'send', '发送给「' + title(n) + '」', n, a.draft)[0] ??
            this.tickets.action(tree, msg, n, '发送草稿给「' + title(n) + '」', 'draft', a.draft);
          this.store.continuity.save('offer', id, a);
        }
        result.buttons.unshift(a.compose);
      }
      return result;
    });
  }
  private scope(
    tree: Snapshot,
    n: Node,
    rows: Node[],
    msg: Incoming,
    future: boolean,
    confirm?: string,
  ) {
    const g = n.grant;
    if (!g?.personal || g.scope !== 'node' || g.anchor !== n.s.id)
      throw Error('该范围需要在工作台单独授权。');
    const candidates = this.access
      .candidates(tree, msg, rows)
      .filter((k) => under(tree, k, n.s.id) && k.s.id !== n.s.id);
    if (candidates.some((k) => !!k.grant))
      throw Error('下级已单独授权，请在工作台核对授权，原有范围保持不变。');
    const members = [n, ...candidates.filter((k) => k.owner?.id === g.link)];
    const digest = hash(members.map((k) => [k.s.id, k.title, k.parent, k.s.workspace]).sort());
    if (confirm) {
      if (confirm !== digest) throw Error('分支已变化，请重新核对。');
      const grant: Grant = {
        ...g,
        version: g.version + 1,
        scope: 'branch',
        future,
        members: members.map((k) => k.s.id),
        rights: future ? ['send', 'report', 'child'] : ['send', 'report'],
      };
      this.store.continuity.save('grant', g.id, grant);
      this.record(
        n.s.id,
        msg.route.platform,
        '已接手当前分支' + (future ? '及未来同目录子任务' : ''),
      );
      return card(
        '已接手当前分支 · ' + members.length + ' 个节点',
        button('查看分支', 'open ' + n.s.id),
      );
    }
    return card(
      [
        '接手当前分支 · ' + members.length + ' 个节点',
        ...members.map((k) => path(members, k)),
        '同目录 · 查看、补充和回传' + (future ? '，包含未来下级，可新增子任务' : '，仅已有节点'),
      ].join('\n'),
      this.tickets.action(tree, msg, n, '确认接手分支', 'branch', JSON.stringify([future, digest])),
      button(
        future ? '仅已有节点' : '包含未来下级和拆分',
        'branch ' + n.s.id + (future ? '' : ' future'),
      ),
      button('取消', 'open ' + n.s.id),
    );
  }
  private choice(msg: Incoming) {
    return this.store.continuity.get<Choice>('choosing', hash(routeKey(msg.route)));
  }
  // An ordinal only refers to the last displayed page of this sender's DM.
  // Resolve it before the bot's original session can interpret it as a form answer.
  selectionInput(msg: Incoming) {
    if (
      msg.route.platform !== 'lark' ||
      msg.route.thread ||
      !privateInput(msg) ||
      msg.quoted ||
      msg.sessionAnchor ||
      msg.requiresExistingSession ||
      msg.unresolvedQuote ||
      msg.attachments?.length
    )
      return;
    const text = msg.text.trim().replace(/[。！？?!]+$/u, '');
    const index = ordinal(text);
    const move = /^(?:下(?:一)?页|查看更多|更多)$/.test(text)
      ? 'more'
      : /^上(?:一)?页$/.test(text)
        ? 'previous'
        : /^(?:取消选择|不选了)$/.test(text)
          ? 'dismiss'
          : undefined;
    const named =
      text.match(/^(?:请|帮我)?(?:选|选择|就选)?(.+?)(?:下的|里的|的)?那(?:个|项)$/u)?.[1] ??
      text.match(/^(?:请|帮我)?(?:选择|就选|选)\s*(.{2,60})$/u)?.[1];
    if (index === undefined && !move && !named) return;
    const choice = this.choice(msg);
    if (choice?.closedUntil && choice.closedUntil > Date.now() && index !== undefined)
      return 'expired-choice';
    if (!choice?.positions || !choice.id) {
      if (index !== undefined && choice && choice.expires > Date.now()) return 'hint';
      return;
    }
    const offer = this.store.continuity.get<Offer>('offer', choice.id);
    if (
      !offer ||
      offer.actor !== routeKey(msg.route) ||
      offer.expires <= Date.now() ||
      offer.receipt
    )
      return 'expired-choice';
    if (move) {
      if (move !== 'dismiss' && !choice[move]) return 'invalid-choice';
      return move + ' ' + choice.id;
    }
    let pos = index === undefined ? undefined : choice.positions[index - 1];
    if (index === undefined && named) {
      const tree = this.access.tree();
      const visible = this.access.candidates(tree, msg, this.access.visible(tree, msg));
      const term = normalize(named);
      const hits = choice.positions.filter((i) => {
        const n = visible.find((k) => k.s.id === offer.matches[i]?.sid);
        if (!n || n.invitation) return false;
        const labels = [
          n.title,
          path(visible, n),
          n.parent ? '子任务' : '主任务',
          ...(n.s.route.platform === 'local'
            ? ['工作台', '电脑', '网页']
            : ['飞书', '私聊', '原聊天']),
        ];
        const parent = visible.find((k) => k.s.id === n.parent && !k.invitation);
        if (parent) labels.push(parent.title);
        return labels.some((label) => normalize(label) === term);
      });
      if (hits.length !== 1) return 'invalid-choice';
      pos = hits[0];
    }
    if (pos === undefined) return 'invalid-choice';
    const original = this.store.current(msg.route);
    if (
      original &&
      /^(?:选(?:择)?)?\s*\d+$/.test(text) &&
      this.m.interactions().some((r) => r.sessionId === original.id && r.mode === 'async')
    )
      return 'conflicting-choice';
    return 'pick ' + choice.id + ' ' + pos;
  }
  private closeChoice(msg: Incoming) {
    this.store.continuity.save('choosing', hash(routeKey(msg.route)), {
      expires: 0,
      closedUntil: Date.now() + 30_000,
    } satisfies Choice);
  }
  private leave(msg: Incoming) {
    this.store.continuity.delete('choosing', hash(routeKey(msg.route)));
    const f = this.access.focus(msg);
    if (f)
      this.store.continuity.save('focus', hash(routeKey(msg.route)), {
        ...f,
        expires: 0,
        guard: true,
      });
    return card(
      '已退出连续对话，任务仍在服务器上。下一条普通消息会先核对去向。',
      button('我的任务', ''),
    );
  }
  routeInput(msg: Incoming) {
    if (
      msg.route.platform === 'local' ||
      msg.requiresExistingSession ||
      msg.unresolvedQuote ||
      msg.sessionAnchor ||
      msg.quoted
    )
      return;
    const natural = privateInput(msg) && msg.route.platform === 'lark' && !msg.route.thread;
    const op = intent(msg.text, natural);
    if (!msg.attachments?.length && natural) {
      const text = msg.text.trim().replace(/[。？！!?]+$/u, '');
      if (op === 'list' || op === 'web') return 'browse ' + op;
      if (
        /^(?:我)?(?:当前|现在)(?:在|正在|接管的|的)?(?:哪个任务|任务是什么|任务|任务进展)[呢吗]?$/.test(
          text,
        ) ||
        text === '查看进展'
      )
        return 'current-task';
      if (
        /^(?:请|帮我)?(?:继续|回到|接管|接着做)(?:上次|刚才|刚刚)(?:的|那个|这个)?(?:任务|会话)$/.test(
          text,
        )
      )
        return 'resume-last';
      if (op?.startsWith('takeover ')) return 'find ' + text;
      if (/^(?:看看|查看|列出|有哪些)?(?:当前任务的?)?子任务(?:有哪些)?$/.test(text))
        return 'subtasks';
      // A free-form continuation is work for the agent unless its entire
      // object is the name of a task the caller can actually see.
      const target = text.match(/^(?:请|帮我)?继续\s*(.+)$/u)?.[1];
      if (!op && target) {
        const tree = this.access.tree();
        if (
          this.access
            .candidates(tree, msg, this.access.visible(tree, msg))
            .some((n) => normalize(n.title) === normalize(target))
        )
          return 'find ' + text;
      }
    }
    if (op && !msg.attachments?.length) return op;
    if (!privateInput(msg)) return;
    const current = this.access.focus(msg);
    const simple = msg.text.trim().replace(/[。！？?!]+$/u, '');
    if (!msg.attachments?.length && /^(继续|好|好的|确认|[1-9]\d*)$/.test(simple)) {
      const choice = this.store.continuity.get<{ expires: number }>(
        'choosing',
        hash(routeKey(msg.route)),
      );
      if (choice && choice.expires > Date.now()) return 'hint';
      if (simple === '继续' && !current && !this.store.current(msg.route)) return 'takeover';
    }
    if (!current) return;
    if (msg.attachments?.length) return 'file';
    return 'say ' + msg.text;
  }
  private startFocus(msg: Incoming, n: Node, guard = false) {
    requireRight(n, 'send');
    this.store.continuity.delete('choosing', hash(routeKey(msg.route)));
    this.store.continuity.save('focus', hash(routeKey(msg.route)), {
      sid: n.s.id,
      grant: n.grant?.id,
      expires: Date.now() + 900000,
      stage: n.s.currentStageId,
      guard,
      revision: this.access.focusRevision(n),
    } satisfies Focus);
  }
  private say(msg: Incoming, tree: Snapshot, rows: Node[], text: string) {
    const f = this.access.focus(msg),
      n = rows.find((k) => k.s.id === f?.sid);
    const input = n && permits(n, 'send') ? this.access.focusState(n, f) : 'resume';
    if (!n || input === 'resume') {
      this.store.continuity.delete('focus', hash(routeKey(msg.route)));
      return card(
        '连续对话已结束或入口已变化。此条未发送。请选择任务，或重新发送到原聊天。',
        button('我的任务', ''),
        button('查找工作台任务', 'takeover'),
      );
    }
    if (!text || text.length > 8000) throw Error('请输入 1 至 8000 字的要求。');
    if (input === 'confirm') {
      return this.recheck(tree, msg, n, text);
    }
    const result = this.submit(tree, rows, msg, n, text);
    this.startFocus(msg, n);
    return result;
  }
  private recheck(tree: Snapshot, msg: Incoming, n: Node, text: string) {
    requireRight(n, 'send');
    return card(
      '目标或任务状态有变化，本条尚未提交。请核对「' +
        title(n) +
        '」 · ' +
        n.s.agent +
        ' · ' +
        status(n) +
        '\n' +
        text.slice(0, 320),
      this.tickets.action(tree, msg, n, '发送给「' + title(n) + '」', 'draft', text),
      button('查看任务', 'open ' + n.s.id),
      button('退出连续对话', 'exit'),
    );
  }

  private handleChatCommand(
    op: string,
    key: string,
    text: string,
    body: string,
    msg: Incoming,
    tree: Snapshot,
    rows: Node[],
  ) {
    const actions = [
      'takeover',
      'find',
      'browse',
      'subtasks',
      'expired-choice',
      'invalid-choice',
      'resume-last',
      'current-task',
      'conflicting-choice',
      'link',
      'tracking',
      'children',
      'back',
      'take',
      'pick',
      'more',
      'previous',
      'roots',
      'choose',
      'today',
      'request',
      'check',
      'withdraw',
      'dismiss',
      'verify',
      'exit',
      'say',
      'file',
      'hint',
      'focus',
      'branch',
      'remove',
      'notify',
      'once',
      'unlink',
    ];
    if (!actions.includes(op)) return;
    if (!privateInput(msg) || msg.quoted || msg.unresolvedQuote || msg.attachments?.length)
      return card('请在机器人本人私聊中单独发送文字接管请求，未提交任何任务。');
    if (op === 'current-task') {
      const focus = this.access.focus(msg);
      const task = rows.find(
        (n) =>
          n.s.id === focus?.sid &&
          focus.expires > Date.now() &&
          n.grant?.id === focus.grant &&
          permits(n, 'send'),
      );
      if (!task)
        return card(
          '当前没有连续对话。发“我的任务”选择，或说“接管 任务名”。',
          button('我的任务', 'browse list'),
        );
      return this.show(rows, task, tree, msg);
    }
    if (op === 'expired-choice') return card('这次选择已结束，请发“我的任务”重新选择。');
    if (op === 'invalid-choice')
      return card('无法确定你选的是哪一项。请点本页任务，或回复对应的序号。');
    if (op === 'conflicting-choice')
      return card('原会话也在等待回答。请直接点任务名称选择，刚才的数字没有提交。');
    if (op === 'find' || op === 'browse' || op === 'subtasks' || op === 'resume-last') {
      if (
        msg.route.platform !== 'lark' ||
        msg.route.thread ||
        msg.sessionAnchor ||
        msg.requiresExistingSession
      )
        return card('请在飞书本人私聊中单独发送。');
      if (op === 'find') return this.lookup(msg, body.slice(op.length).trim(), undefined, 'find');
      if (op === 'browse')
        return this.lookup(
          msg,
          key === 'web' ? '工作台' : '',
          undefined,
          key === 'web' ? 'web' : 'list',
        );
      const f = this.access.focus(msg);
      if (op === 'resume-last') {
        const last = rows.find(
          (n) => n.s.id === f?.sid && n.grant?.id === f.grant && permits(n, 'send'),
        );
        if (!last) return this.lookup(msg, '', undefined, 'list');
        return this.present(
          msg,
          code(),
          {
            flow: 'find',
            actor: routeKey(msg.route),
            expires: Date.now() + 300000,
            draft: '',
            query: '',
            recent: false,
            roots: false,
            page: 0,
            selected: last.s.id,
            matches: [{ sid: last.s.id, version: fingerprint(tree, last, 'claim') }],
          },
          true,
        );
      }
      const parent = key
        ? find(rows, key)
        : rows.find((n) => n.s.id === f?.sid && f.expires > Date.now());
      if (!parent || !permits(parent, 'send'))
        return card('请先发“接管 任务名”进入父任务。', button('我的任务', 'browse list'));
      const children = this.access
        .candidates(tree, msg, rows)
        .filter((n) => n.parent === parent.s.id && !n.invitation);
      if (!children.length) return card('「' + title(parent) + '」下没有可见的子任务。');
      return this.present(msg, code(), {
        flow: 'children',
        actor: routeKey(msg.route),
        expires: Date.now() + 300000,
        draft: '',
        query: '',
        recent: false,
        roots: false,
        page: 0,
        fromParent: parent.s.id,
        matches: children.map((n) => ({
          sid: n.s.id,
          version: fingerprint(tree, n, 'claim'),
        })),
      });
    }
    if (op === 'link' || op === 'tracking') return this.enrollment(msg, tree, op === 'tracking');
    if (op === 'hint')
      return card(
        this.choice(msg)?.positions?.length
          ? '请回复具体序号，例如“第一个”，或直接点任务名称。'
          : '请点卡片上的按钮确认，回复数字或“好”不会接手任务。\n换个任务可发“接管 A 型开发”或“我的任务”。',
      );
    if (op === 'verify') return this.access.review(tree, msg, key, text);
    if (op === 'exit') return this.leave(msg);
    if (op === 'say') return this.say(msg, tree, rows, body.slice(3).trim());
    if (op === 'file')
      return card('连续对话目前只接受文字，请退出后在原会话上传。', button('退出连续对话', 'exit'));
    if (op === 'unlink') {
      const link = this.access.links().find((l) => sameChat(l.route, msg.route));
      if (!link) throw Error('当前私聊没有关联。');
      if (key === link.id) {
        this.unlink(link.id);
        return card('本人关联和接续权限已移除。原聊天保留。');
      }
      return card(
        '将撤销此私聊的全部接续入口及个人策略。',
        button('确认解除关联', 'unlink ' + link.id),
        button('取消', 'list'),
      );
    }
    if (op === 'takeover') return this.lookup(msg, body.slice(op.length).trim());
    if (op === 'take') return this.take(msg, key);
    if (op === 'check' || op === 'withdraw') {
      if (op === 'check' && this.access.invitedNode(tree, msg))
        return this.enrollment(msg, tree, true);
      const v = this.access.verification(key);
      if (routeKey(v.route) !== routeKey(msg.route)) throw Error('请求不可用。');
      if (op === 'withdraw' && v.state === 'pending') {
        this.store.continuity.delete('verification', key);
        return card('申请已取消。');
      }
      if (v.state === 'approved') return this.lookup(msg, v.query, v);
      if (v.state === 'denied') return card('验证未获通过，本次未接手。');
      return this.access.waiting(v, '刚刚检查过，管理员还没有批准');
    }
    if (['focus', 'branch', 'remove', 'notify', 'once'].includes(op)) {
      const n = find(rows, key);
      requireRight(n, 'send');
      const g = n.grant;
      if (op === 'focus') {
        const prev = this.access.focus(msg);
        this.startFocus(msg, n, !!prev && prev.sid !== n.s.id);
        return card(
          '当前对话 → ' + title(n) + ' · 15 分钟无操作后退出。直接发送文字可继续此任务。',
          button('退出连续对话', 'exit'),
          button('查看任务', 'open ' + key),
        );
      }
      if (!g?.active) throw Error('请先确认接手。');
      if (op === 'branch') return this.scope(tree, n, rows, msg, text === 'future');
      if (op === 'remove' && (g.personal || g.requested))
        return card(
          '移除「' +
            title(tree.nodes.get(g.anchor)!) +
            '」' +
            (g.scope === 'branch' ? '及已授权下级' : '') +
            '的接续权限，运行中的工作继续。',
          this.tickets.action(tree, msg, n, '确认移除', 'remove'),
          button('取消', 'open ' + key),
        );
      if (op === 'notify' && (g.personal || g.requested))
        return card(
          '通知范围 · ' +
            title(tree.nodes.get(g.anchor)!) +
            (g.scope === 'branch' ? '及已授权下级' : ''),
          this.tickets.action(tree, msg, n, g.notify ? '关闭主动通知' : '推送待办和进展', 'notify'),
          ...(!g.notify ? [button('补充并仅通知本次', 'once ' + key)] : []),
          button('返回任务', 'open ' + key),
        );
      if (op === 'once' && (g.personal || g.requested) && !g.notify) {
        if (!text)
          return card(
            '仅本次执行返回结果后提醒。也可发送 /tab work once ' + key + ' 要求',
            ...this.tickets.form(tree, msg, 'once', '发送给「' + title(n) + '」并提醒', n),
          );
        return this.submit(tree, rows, msg, n, text, false, true);
      }
      throw Error('此入口由工作台管理。');
    }
    const a = this.offer(msg, key);
    if (a.receipt) throw Error('该请求已经处理。');
    if (op === 'dismiss') {
      this.store.continuity.delete('offer', key);
      if (this.choice(msg)?.id === key) this.closeChoice(msg);
      return card('已取消，未启动执行。');
    }
    if (op === 'request') {
      this.store.continuity.delete('offer', key);
      return this.access.request(msg, a.query);
    }
    if (op === 'today')
      return this.lookup(msg, a.query.replace(/刚才|刚刚/g, '今天'), undefined, a.flow);
    if (op === 'children' || op === 'back') {
      const visible = this.access.candidates(tree, msg, rows);
      const sid = op === 'children' ? a.selected : a.fromParent;
      const parent = visible.find((k) => k.s.id === sid);
      if (!parent || parent.invitation) throw Error('请重新打开任务。');
      const children = visible.filter((k) => k.parent === sid && !k.invitation);
      if (op === 'children' && !children.length) throw Error('暂无可查看的子任务，请重新打开。');
      const items = op === 'children' ? children : [parent];
      this.store.continuity.delete('offer', key);
      return this.present(msg, code(), {
        ...a,
        draft: '',
        selected: op === 'children' ? undefined : sid,
        fromParent: op === 'children' ? sid : undefined,
        page: 0,
        roots: false,
        recent: false,
        matches: items.map((k) => ({ sid: k.s.id, version: fingerprint(tree, k, 'claim') })),
      });
    }
    if (op === 'choose' && a.matches.length === 1 && !a.fromParent) {
      this.store.continuity.delete('offer', key);
      return this.lookup(msg, '', undefined, a.flow);
    }
    if (op === 'pick') {
      const match = a.matches[Number(text)];
      if (
        !match ||
        !/^\d+$/.test(text) ||
        (a.flow && !this.choice(msg)?.positions?.includes(Number(text))) ||
        !a.matches
          .filter((m) => !a.roots || !tree.nodes.get(m.sid)?.parent)
          .slice(a.page * 3, a.page * 3 + 3)
          .includes(match)
      )
        throw Error('请从当前候选中选择。');
      a.selected = match.sid;
    } else {
      a.selected = undefined;
      if (op === 'roots') {
        a.roots = true;
        a.page = 0;
      }
      if (op === 'more') {
        if (a.flow && !this.choice(msg)?.more) throw Error('已经是最后一页。');
        a.page++;
      }
      if (op === 'previous') a.page = Math.max(a.page - 1, 0);
    }
    // Never let an old confirmation button operate on a later selection.
    this.store.continuity.delete('offer', key);
    const view = this.present(msg, code(), a, op === 'pick');
    // A second tap or an immediately repeated "第二个" is not a work instruction.
    if (a.flow && op === 'pick' && !this.choice(msg)) this.closeChoice(msg);
    return view;
  }

  async handle(msg: Incoming): Promise<Card> {
    this.access.prune();
    if (!this.allowed(msg.route) || this.stopped) throw Error('入口已失效。');
    if (msg.quoted || msg.unresolvedQuote || msg.attachments?.length)
      throw Error('请在原聊天中单独发送管理命令。');
    const body = msg.text.trim().replace(/^\/tab\s+work(?:\s+|$)/, '');
    const [op = '', key = '', ...extras] = body.split(/\s+/);
    const text = body.replace(/^\S+\s+\S+\s*/, '').trim();
    if (op === 'pair') {
      const c = this.access.challenge(key);
      if (
        c.proof ||
        c.account !== msg.route.account ||
        msg.groupMessage ||
        msg.direct !== true ||
        msg.route.platform === 'local'
      )
        throw Error('请在指定机器人私聊中发送一次有效的配对命令。');
      this.store.continuity.save('challenge', key, { ...c, proof: { ...msg.route, thread: '' } });
      return card('身份已验证，请返回工作台核对账号并确认关联。不会自动公开任何任务。');
    }
    const tree = this.access.tree(),
      rows = this.access.visible(tree, msg);
    const result = this.handleChatCommand(op, key, text, body, msg, tree, rows);
    if (result) return result;
    if (op === 'new')
      return card(
        '创建独立主任务，使用本聊天默认工作区，提交后立即运行。也可以发送 /tab task 任务目标。',
        ...this.tickets.form(tree, msg, 'new', '创建并执行'),
        button('返回目录', ''),
      );
    if (op === 'compose') {
      const form = this.store.continuity.get<Ticket>('form', key);
      if (
        !form ||
        form.expires <= Date.now() ||
        form.actor !== routeKey(msg.route) ||
        !text ||
        text.length > 2000
      )
        throw Error('请重新打开任务表单。');
      this.store.continuity.delete('form', key);
      if (form.op === 'new') {
        await this.newRoot(msg, text);
        return card('主任务已建立。', button('我的任务', ''));
      }
      const target = find(rows, form.sid);
      if (fingerprint(tree, target, form.op) !== form.fingerprint) {
        if (form.op === 'send' || form.op === 'once') return this.recheck(tree, msg, target, text);
        throw Error('任务已更新，请重新打开表单。');
      }
      return this.handle({ ...msg, text: '/tab work ' + form.op + ' ' + form.sid + ' ' + text });
    }
    if (['', 'list', 'pending', 'search'].includes(op))
      return this.directory(rows, op, [key, ...extras], msg);
    if (op === 'confirm') return this.execute(key, tree, rows, msg);
    const n = find(rows, key),
      id = short(rows, n);
    if (op === 'open') return this.show(rows, n, tree, msg, Number(extras[0] ?? 1));
    if (n.grant && !n.grant.active) throw Error('请先打开任务确认接手。');
    if (op === 'send') {
      requireRight(n, 'send');
      if (!text)
        return card(
          '向「' +
            title(n) +
            '」补充要求\n/tab work send ' +
            id +
            ' 具体要求\n主聊天不会自动切换。',
          ...this.tickets.form(tree, msg, 'send', '发送给「' + title(n) + '」', n),
          button('返回任务', 'open ' + id),
        );
      return this.submit(tree, rows, msg, n, text);
    }
    if (op === 'child') {
      requireRight(n, 'child');
      if (n.grant && !n.grant.future) throw Error('入口未包含未来下级。');
      if (!text)
        return card(
          '直接父任务 · ' +
            path(rows, n) +
            '\n/tab work child ' +
            id +
            ' 目标\n也可填写 目标 | 验收条件 | Agent | 依赖节点码，多项以英文逗号分隔。',
          ...this.tickets.form(tree, msg, 'child', '预览子任务', n),
          button('返回任务', 'open ' + id),
        );
      const [goal, criteria, agent, deps] = text.split('|').map((v) => v.trim());
      if (!goal || goal.length > 8000) throw Error('请填写有效目标。');
      const dependencies = deps
        ? deps.split(',').map((k) => {
            const dep = find(rows, k.trim());
            if (dep.parent !== n.s.id || !dep.s.taskId || (dep.grant && !dep.grant.active))
              throw Error('依赖必须是可见的同级编排节点。');
            return dep.s.taskId;
          })
        : [];
      const input = {
        title: goal.slice(0, 60),
        objective: goal,
        criteria: criteria || '按目标完成并提供可核验成果',
        agent: agent ? agentKind(agent) : n.s.agent,
        dependencies,
      };
      const impact = affectedNodes(tree, n, rows);
      return card(
        [
          '新增到 ' + path(rows, n),
          goal,
          input.criteria,
          '执行者 ' + input.agent + ' · 继承父级目录 · 仅创建',
          deps ? '等待 ' + deps : '',
          impact.length ? '以下结论将失效 ' + impact.map(title).join(' / ') : '',
        ]
          .filter(Boolean)
          .join('\n'),
        this.tickets.action(tree, msg, n, '确认创建', 'child', JSON.stringify(input)),
        button('返回任务', 'open ' + id),
      );
    }
    if (op === 'requests') return this.requests(tree, n, msg, id);
    if (op === 'answer') {
      requireRight(n, 'approve');
      const request = extras[0] || '';
      if (
        !this.m
          .interactions()
          .some(
            (r) =>
              r.sessionId === n.s.id &&
              r.id === request &&
              r.kind === 'question' &&
              (!n.grant || r.createdAt >= n.grant.since),
          )
      )
        throw Error('请求已过期或不属于本节点。');
      const answers = answersSchema.parse(JSON.parse(text.slice(request.length).trim()));
      this.m.answer(n.s.id, request, { answers });
      this.record(n.s.id, msg.route.platform, '已回答问题');
      return card('已提交回答。');
    }
    if (op === 'control') {
      requireRight(n, 'control');
      const affected = affectedNodes(tree, n, rows, true);
      return controlCard(
        affected,
        this.tickets.action(tree, msg, n, '确认暂停', 'pause'),
        this.tickets.action(tree, msg, n, '确认恢复', 'resume'),
        this.tickets.action(tree, msg, n, '确认取消整条分支', 'cancel'),
      );
    }
    if (['settings', 'models', 'model', 'relay'].includes(op))
      return this.settings(tree, n, msg, id, op, text);
    throw Error('请用 /tab work 重新选择。');
  }
}
