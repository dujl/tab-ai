import { randomUUID } from 'node:crypto';
import { LarkTaskBindings } from '../lark-task-bindings.js';
import { clues, clearMatch, privateInput, rank } from '../chat-takeover.js';
import { sessionWorkspace } from '../session-workspace.js';
import type { Manager } from '../manager.js';
import { routeKey, type Incoming, type Route, type Channel } from '../types.js';
import { sameChat } from '../virtual-sessions.js';
import { type TaskPresentation } from '../task-status.js';
import { type TaskJob, type TaskRecord } from '../task-model.js';
import {
  type LarkBinding,
  type GroupTarget,
  type Entry,
  type EntryDraft,
  type Verification,
  type Link,
  type Invitation,
  type RootPolicy,
  type Focus,
  type Node,
  type Snapshot,
  type Grant,
  type Card,
  type Ticket,
  type Activity,
  type Notice,
  type Challenge,
  entrySchema,
  pairSchema,
  confirmationSchema,
  revokeSchema,
  policySchema,
  invitationSchema,
  decisionSchema,
  grantSchema,
  lifetime,
} from './types.js';
import { under, permits } from './tree.js';
import { hash, code, endpoint, fingerprint } from './tickets.js';
import { button, card, title, path, status } from './cards.js';

// Preserve the on-disk keys so existing task restrictions and revocations survive upgrades.
const chatRootPolicyKind = 'mobile-root';
const chatDenialKind = 'mobile-deny';
// Only translate known system events for display. Leave stored history and user text intact.
const legacyActivityLabels = new Map([
  ['已接入手机', '已接入私聊'],
  ['已允许手机查找', '已允许私聊查找'],
  ['已移除手机分支权限', '已移除此分支的聊天权限'],
  ['已撤销手机入口', '已撤销聊天入口'],
  ['已接手，电脑仍可继续操作', '已接手，工作台仍可继续操作'],
]);
// origin encodes the original route. It is used only for grant checks.
function grantView({ origin: _origin, ...view }: Grant) {
  return view;
}
// A link is the verified private endpoint of this instance's owner. It never replaces
// Session.route, which is also used for task tools, acceptance and native approvals.
export class ContinuityAccess {
  private readonly store;
  readonly larkBindings: LarkTaskBindings;
  private readonly drafts = new Map<string, EntryDraft>();
  constructor(
    private readonly m: Pick<Manager, 'store' | 'config' | 'taskCatalog'>,
    private readonly allowed: (r: Route) => boolean,
    channel: (account: string) => Channel | undefined,
    deliver: (target: Incoming, card: Card) => Promise<void>,
    private readonly hooks: {
      stopped(): boolean;
      submit(tree: Snapshot, n: Node, msg: Incoming, confirmed: boolean, binding: string): string;
      notice(sid: string, text: string, request?: string, only?: string): void;
    },
  ) {
    this.store = m.store;
    this.larkBindings = new LarkTaskBindings({
      store: this.store,
      channel,
      allowed,
      deliver,
      identity: (dm) => this.identity(dm),
      owner: (group) => {
        const matches = this.links().filter(
          ({ route: r }) =>
            r.platform === 'lark' &&
            r.account === group.account &&
            r.sender === group.sender &&
            r.conversation !== group.conversation &&
            !r.thread,
        );
        if (matches.length === 1) return matches[0]!.route;
      },
      targets: (dm, query) => this.bindingTargets(dm, query),
      validate: (dm, t) => {
        this.bindingTarget(dm, t);
      },
      activate: (dm, t) => this.activateBinding(dm, t),
      describe: (b) => this.describeBinding(b),
      submit: (b, msg, confirmed) => this.submitBinding(b, msg, confirmed),
      current: (route) => {
        const f = this.focus({ id: '', text: '', route });
        if (f && f.expires > Date.now() && !f.guard) return f.sid;
      },
      record: (...args) => this.record(...args),
    });
  }
  private bindingRows(dm: Route) {
    const tree = this.tree(),
      msg = { id: '', text: '', direct: true, route: dm };
    const rows = this.candidates(tree, msg, this.visible(tree, msg)).filter((n) => {
      const g = n.grant;
      return (
        n.t &&
        n.s.route.platform === 'local' &&
        !n.invitation &&
        (n.owner ||
          (g?.rights.includes('send') &&
            (g.active ||
              (g.anchor === n.s.id &&
                g.scope === 'node' &&
                !g.notify &&
                !g.future &&
                g.rights.length === 1))))
      );
    });
    return { tree, rows };
  }
  private bindingRevision(tree: Snapshot, n: Node) {
    return hash([fingerprint(tree, n, 'claim'), n.owner?.id, n.grant?.link]);
  }
  private bindingTarget(dm: Route, t: GroupTarget) {
    const { tree, rows } = this.bindingRows(dm);
    const n = rows.find((n) => n.s.id === t.sid);
    if (!n || this.bindingRevision(tree, n) !== t.version)
      throw Error('任务或权限已更新，请重新申请接管。');
    return n;
  }
  private activateBinding(dm: Route, t: GroupTarget) {
    const n = this.bindingTarget(dm, t);
    if (n.owner) return this.grantNode(n, n.owner, false).id;
    const g = n.grant!;
    if (!g.active)
      this.store.continuity.save('grant', g.id, {
        ...g,
        active: true,
        since: Date.now(),
        version: g.version + 1,
      });
    return g.id;
  }
  searchable(rows: Node[]) {
    return rows.map((n) => ({
      key: n.s.id,
      title: n.title,
      path: path(rows, n),
      objective: n.invitation ? '' : (n.t?.objective ?? ''),
      root: !n.parent,
      web: n.s.route.platform === 'local',
      created: n.t?.createdAt ?? n.s.createdAt,
      activity: this.store.latestEvent(n.s.id, 'user')?.at ?? n.t?.createdAt ?? n.s.createdAt,
    }));
  }
  private async bindingTargets(dm: Route, query: string): Promise<GroupTarget[]> {
    if (query.length > 2000) throw Error('请把任务描述缩短到 2000 字以内。');
    const { tree, rows } = this.bindingRows(dm);
    const q = clues(query);
    const search = this.searchable(rows);
    const ids = await rank(search, this.store, q);
    if (!this.allowed(dm) || this.hooks.stopped()) throw Error('入口已失效。');
    const current = this.bindingRows(dm);
    const nodes = new Map(rows.map((n) => [n.s.id, n]));
    const liveNodes = new Map(current.rows.map((n) => [n.s.id, n]));
    const matches = new Map(search.map((row) => [row.key, row]));
    return ids.map((sid) => {
      const n = nodes.get(sid)!;
      const live = liveNodes.get(sid);
      const version = this.bindingRevision(tree, n);
      const match = matches.get(sid)!;
      if (
        !live ||
        version !== this.bindingRevision(current.tree, live) ||
        match.path !== path(current.rows, live)
      )
        throw Error('任务或授权已变化，请重新查找。');
      return {
        sid,
        title: title(n),
        path: match.path,
        status: status(n),
        created: match.created,
        version,
        clear: clearMatch(match, q),
      };
    });
  }
  private boundNode(b: LarkBinding) {
    const tree = this.tree();
    const n = this.visible(tree, { id: '', text: '', route: b.owner, direct: true }).find(
      (n) => n.s.id === b.sid && n.grant?.id === b.grant && permits(n, 'send'),
    );
    if (n && n.t && n.s.route.platform === 'local' && this.identity(b.owner) === b.identity)
      return { tree, n };
  }
  private describeBinding(b: LarkBinding) {
    const match = this.boundNode(b);
    if (!match) return;
    const { tree, n } = match;
    const latest = this.store.latestEvent(b.sid, 'response');
    return {
      title: title(n),
      parent: n.parent,
      status: status(n),
      version: fingerprint(tree, n, 'send'),
      confirm: ['completed', 'review'].includes(n.t!.state),
      latest:
        latest && latest.id > b.afterEventId && latest.at >= Math.max(b.since, n.grant!.since)
          ? latest.text.slice(0, 700)
          : undefined,
    };
  }
  private submitBinding(b: LarkBinding, msg: Incoming, confirmed: boolean) {
    const match = this.boundNode(b);
    if (!match) throw Error('入口授权已失效。');
    return this.hooks.submit(match.tree, match.n, msg, confirmed, b.id);
  }
  prune() {
    const now = Date.now();
    this.store.continuity.pruneExpired(now);
    for (const [id, x] of this.drafts) if (x.expires < now) this.drafts.delete(id);
  }
  tree(): Snapshot {
    const sessions = this.store.list(),
      tasks = this.store.taskRecords(),
      byTask = new Map<string, Node>(),
      nodes = new Map<string, Node>();
    let presentations: Map<string | undefined, TaskPresentation | undefined> | undefined;
    const bySession = new Map(tasks.map((t) => [t.sessionId, t]));
    for (const s of sessions) {
      const t = bySession.get(s.id);
      const n: Node = {
        presentation: () => {
          presentations ??= new Map(this.m.taskCatalog().map((n) => [n.sessionId, n.presentation]));
          return presentations.get(s.id);
        },
        s,
        t,
        policy: t ? this.store.continuity.get<RootPolicy>(chatRootPolicyKind, t.rootId) : undefined,
        title: t?.title || s.title || s.id.slice(0, 8),
      };
      nodes.set(s.id, n);
      if (t) byTask.set(t.id, n);
    }
    for (const n of nodes.values()) {
      n.parent = n.t?.parentId
        ? byTask.get(n.t.parentId)?.s.id
        : !n.t
          ? (n.s.parentSessionId ?? n.s.topicParentId)
          : undefined;
    }
    return { nodes, byTask };
  }
  links() {
    return this.store.continuity
      .list<Link>('link')
      .filter(
        (l) => this.allowed(l.route) && (!l.identity || l.identity === this.identity(l.route)),
      );
  }
  grants() {
    return this.store.continuity.list<Grant>('grant');
  }
  private link(id: string) {
    const l = this.links().find((l) => l.id === id);
    if (!l) throw Error('私聊未关联或已失效，请先在工作台验证身份。');
    return l;
  }
  state() {
    return {
      links: this.links().map(({ identity: _identity, ...link }) => link),
      invitations: this.invitations().map(({ id, route, title, expires }) => ({
        id,
        route,
        title,
        expires,
      })),
      workspaces: this.m.config.workspaces,
      requests: this.store.continuity
        .list<Verification>('verification')
        .filter((v) => v.state === 'pending' && v.expires > Date.now() && this.allowed(v.route)),
      entries: this.grants().map(grantView),
      challenges: this.store.continuity
        .list<Challenge>('challenge')
        .filter((c) => c.expires > Date.now()),
      activity: this.store.continuity.list<Activity>('activity', 80).map((event) => ({
        ...event,
        summary: legacyActivityLabels.get(event.summary) ?? event.summary,
      })),
      deliveries: this.store.continuity
        .list<Notice>('notice', 30)
        .map(({ id, sid, at, state, grant }) => ({ id, sid, at, state, grant })),
    };
  }
  pair(raw: unknown) {
    this.prune();
    const { account } = pairSchema.parse(raw);
    if (!this.m.config.channels.some((c) => c.id === account)) throw Error('机器人不存在');
    const id = code(),
      challenge: Challenge = { id, account, expires: Date.now() + lifetime };
    this.store.continuity.save('challenge', id, challenge);
    return { ...challenge, command: '/tab work pair ' + id };
  }
  challenge(id: string) {
    const c = this.store.continuity.get<Challenge>('challenge', id);
    if (!c || c.expires <= Date.now()) throw Error('配对已失效，请在工作台重新发起。');
    return c;
  }
  confirm(id: string, raw: unknown) {
    const c = this.challenge(id),
      proof = c.proof;
    const { sender, conversation } = confirmationSchema.parse(raw);
    if (
      !proof ||
      !this.allowed(proof) ||
      sender !== proof.sender ||
      proof.conversation !== conversation
    )
      throw Error('请核对私聊账号后确认。');
    const link = this.links().find((l) => sameChat(l.route, proof)) ?? {
      id: randomUUID(),
      route: proof,
      at: Date.now(),
    };
    this.store.atomic(() => {
      this.store.continuity.save('link', link.id, link);
      this.store.continuity.delete('challenge', id);
    });
    return link;
  }
  private valid(n: Node) {
    return (
      !['closed', 'detached'].includes(n.s.status) &&
      this.allowed(n.s.route) &&
      this.store.current(n.s.route)?.id === n.s.id
    );
  }
  eligible(n: Node) {
    // Only local tasks or explicitly paired original private chats can be shared.
    return (
      !n.policy?.private &&
      this.valid(n) &&
      (n.s.route.platform === 'local' ||
        (n.s.channelContext?.conversationType === 'direct' &&
          this.links().some((l) => sameChat(l.route, n.s.route))))
    );
  }
  covers(tree: Snapshot, g: Grant, n: Node) {
    return (
      !n.policy?.private &&
      (!g.personal ||
        this.personalAccess(
          tree,
          n,
          this.links().find((l) => l.id === g.link),
          g.personal,
        )) &&
      g.workspace === n.s.workspace &&
      endpoint(n.s.route) === g.origin &&
      under(tree, n, g.anchor) &&
      (g.future || g.members.includes(n.s.id)) &&
      !g.excluded.some((sid) => under(tree, n, sid))
    );
  }
  active(tree: Snapshot, g: Grant, n: Node) {
    return g.active || !!g.activeRoots?.some((sid) => under(tree, n, sid));
  }
  // The workbench uses the same checks as message routing. A verified
  // conversation can remain authorized after its short-lived focus expires.
  focusState(n: Node, f: Focus | undefined) {
    if (
      !f ||
      f.sid !== n.s.id ||
      f.grant !== n.grant?.id ||
      f.expires <= Date.now() ||
      f.stage !== n.s.currentStageId
    )
      return 'resume';
    return f.guard || f.revision !== this.focusRevision(n) ? 'confirm' : 'direct';
  }
  private entryView(n: Node, g: Grant, link: Link | undefined) {
    if (!link || !this.eligible(n)) return { input: 'unavailable', locations: [] };
    if (!g.active) return { input: 'discover', locations: [] };
    if (!g.rights.includes('send')) return { input: 'read', locations: [] };
    const focus = this.store.continuity.get<Focus>('focus', hash(routeKey(link.route)));
    const input = this.focusState({ ...n, grant: g }, focus);
    return {
      input,
      focusUntil: input === 'direct' ? focus?.expires : undefined,
      locations:
        link.route.platform === 'lark' ? this.larkBindings.locations(link.route, n.s.id, g.id) : [],
    };
  }
  entries(key: string) {
    const tree = this.tree(),
      n = this.resolveKey(tree, key),
      links = this.links();
    return {
      sid: n.s.id,
      eligible: this.eligible(n),
      private: !!n.policy?.private,
      personal: links.filter((l) => this.personalAccess(tree, n, l)).map((l) => l.id),
      entries: this.grants()
        .filter((g) => this.covers(tree, g, n))
        .map((g) => {
          const grant = { ...g, active: this.active(tree, g, n) };
          return {
            ...grantView(grant),
            ...this.entryView(
              n,
              grant,
              links.find((l) => l.id === g.link),
            ),
          };
        }),
      original: n.s.route.platform !== 'local',
    };
  }
  private resolveKey(tree: Snapshot, key: string) {
    const n = key.startsWith('task:')
      ? tree.byTask.get(key.slice(5))
      : key.startsWith('session:')
        ? tree.nodes.get(key.slice(8))
        : undefined;
    if (!n) throw Error('任务不存在或尚未建立会话');
    return n;
  }
  private prepare(tree: Snapshot, key: string, entry: Entry) {
    const link = this.link(entry.link);
    let n = this.resolveKey(tree, key);
    if (entry.scope === 'tree') {
      const seen = new Set<string>();
      while (n.parent && !seen.has(n.s.id)) {
        seen.add(n.s.id);
        n = tree.nodes.get(n.parent) ?? n;
      }
    }
    if (!this.eligible(n) || sameChat(link.route, n.s.route))
      throw Error('请选择有效的网页任务或已关联的其他私聊。原聊天无需重复接入，群任务不能转发。');
    const origin = endpoint(n.s.route),
      workspace = n.s.workspace;
    const affected = [...tree.nodes.values()].filter(
      (k) => k.s.id === n.s.id || (entry.scope !== 'node' && under(tree, k, n.s.id)),
    );
    const members = affected.filter(
      (k) => this.eligible(k) && endpoint(k.s.route) === origin && k.s.workspace === workspace,
    );
    const conflicts = this.grants().filter(
      (g) => g.link === entry.link && members.some((k) => this.covers(tree, g, k)),
    );
    if (conflicts.length) throw Error('该私聊已有覆盖此范围的授权，请先核对或撤销原授权。');
    const signature = hash([
      entry,
      origin,
      workspace,
      n.s.id,
      members.map((k) => [k.s.id, k.parent, k.title, k.s.route, k.s.agent]).sort(),
    ]);
    return { n, members, signature, origin, workspace, skipped: affected.length - members.length };
  }
  preview(key: string, raw: unknown) {
    this.prune();
    const entry = entrySchema.parse(raw),
      p = this.prepare(this.tree(), key, entry),
      token = code();
    this.drafts.set(token, {
      sid: p.n.s.id,
      nodeKey: key,
      entry,
      signature: p.signature,
      expires: Date.now() + lifetime,
    });
    return {
      token,
      anchor: p.n.s.id,
      targets: p.members.map((n) => ({ sid: n.s.id, title: n.title })),
      skipped: p.skipped,
      disclosure:
        p.n.s.route.platform === 'local'
          ? '只投递到选定私聊，原网页保留完整历史。'
          : '执行结果仍会发回原私聊，新增私聊可查看获准任务。',
    };
  }
  grant(key: string, raw: unknown) {
    const { token } = grantSchema.parse(raw);
    const prior = this.store.continuity.get<Grant>('grant', token);
    if (prior) return prior;
    const draft = this.drafts.get(token);
    if (!draft || draft.expires < Date.now() || draft.nodeKey !== key)
      throw Error('请重新预览入口');
    const { entry } = draft,
      p = this.prepare(this.tree(), key, entry);
    if (p.signature !== draft.signature) throw Error('任务范围已更新，请重新预览。');
    const grant: Grant = {
      ...entry,
      id: token,
      anchor: p.n.s.id,
      members: p.members.map((n) => n.s.id),
      excluded: [],
      version: 1,
      active: !entry.discover,
      origin: p.origin,
      workspace: p.workspace,
      since: Date.now(),
      future: entry.scope !== 'node' && entry.future,
    };
    this.store.continuity.save('grant', grant.id, grant);
    this.drafts.delete(token);
    this.record(grant.anchor, '工作台', grant.active ? '已接入私聊' : '已允许私聊查找');
    if (grant.active)
      this.hooks.notice(grant.anchor, '已接入任务，可从此处继续。', undefined, grant.id);
    return grant;
  }
  checkLink(id: string) {
    this.link(id);
  }
  discover(sid: string, link: string) {
    if (this.store.continuity.get('created', sid)) return;
    const key = 'session:' + sid;
    const { token } = this.preview(key, {
      link,
      scope: 'branch',
      future: true,
      rights: ['send', 'child', 'report'],
      discover: true,
      notify: true,
    });
    this.grant(key, { token });
    this.store.continuity.save('created', sid, { link });
  }
  revoke(id: string, raw: unknown) {
    const { version, exclude } = revokeSchema.parse(raw);
    const g = this.grants().find((v) => v.id === id);
    if (!g || g.version !== version) throw Error('授权已变更，请刷新。');
    if (exclude && exclude !== g.anchor) {
      const tree = this.tree(),
        n = tree.nodes.get(exclude);
      if (!n || !this.covers(tree, g, n)) throw Error('节点不在该范围内。');
      g.excluded.push(exclude);
      this.store.continuity.save('grant', id, { ...g, version: version + 1 });
    } else this.store.continuity.delete('grant', id);
    const link = this.store.continuity.get<Link>('link', g.link);
    if (link)
      this.store.continuity.save(
        chatDenialKind,
        hash([endpoint(link.route), exclude ?? g.anchor]),
        {
          branch: !!exclude || g.scope !== 'node',
        },
      );
    this.record(g.anchor, '工作台', exclude ? '已移除此分支的聊天权限' : '已撤销聊天入口');
    return { ok: true };
  }
  unlink(id: string) {
    const link = this.store.continuity.get<Link>('link', id);
    if (!link) throw Error('关联已失效');
    this.store.atomic(() => {
      for (const g of this.grants())
        if (g.link === id || g.origin === endpoint(link.route))
          this.revoke(g.id, { version: g.version });
      this.store.continuity.delete('link', id);
      for (const i of this.invitations())
        if (sameChat(i.route, link.route)) this.store.continuity.delete('invitation', i.id);
      for (const v of this.store.continuity.list<Verification>('verification'))
        if (sameChat(v.route, link.route)) this.store.continuity.delete('verification', v.id);
    });
    return { ok: true };
  }
  record(sid: string, actor: string, summary: string) {
    const id = randomUUID();
    this.store.continuity.save('activity', id, { sid, actor, summary, id, at: Date.now() });
  }
  visible(tree: Snapshot, msg: Incoming) {
    const direct = msg.direct === true && !msg.groupMessage;
    const link = direct ? this.links().find((l) => sameChat(l.route, msg.route)) : undefined;
    const grants = link ? this.grants().filter((g) => g.link === link.id) : [];
    const rows: Node[] = [];
    for (const n of tree.nodes.values()) {
      if (sameChat(n.s.route, msg.route)) {
        if (this.valid(n)) rows.push({ ...n, original: true });
        continue;
      }
      const grant = grants.find((g) => this.covers(tree, g, n));
      if (grant && this.eligible(n))
        rows.push({ ...n, grant: { ...grant, active: this.active(tree, grant, n) } });
    }
    return rows;
  }
  authorizedJob(sid: string, entry: NonNullable<TaskJob['entry']>) {
    if (
      entry.binding &&
      !this.larkBindings.authorized(entry.binding, entry.sender ?? '', sid, entry.id)
    )
      return false;
    // A sibling may have been activated or excluded. Re-evaluate the actual target.
    const g = this.grants().find(
      (g) => g.id === entry.id && g.version >= entry.version && g.rights.includes('send'),
    );
    if (!g || !this.links().some((l) => l.id === g.link)) return false;
    const tree = this.tree(),
      n = tree.nodes.get(sid);
    return (
      !!n &&
      (entry.stage === undefined || entry.stage === (n.s.currentStageId ?? null)) &&
      this.eligible(n) &&
      this.covers(tree, g, n) &&
      this.active(tree, g, n)
    );
  }

  // Called only on the first insertion of a dashboard root, in the same transaction.
  // A replay, a new link or a relaxed policy must never adopt earlier tasks.
  stamp(t: TaskRecord, mode?: 'manual' | 'private' | 'personal') {
    const owners =
      mode === 'private' || mode === 'manual'
        ? []
        : this.links()
            .filter((l) => l.personal?.workspace === t.workspace)
            .map((l) => ({ link: l.id, version: l.personal!.version }));
    if (mode === 'personal' && !owners.length)
      throw Error('本人入口或目录已变化，请重新选择接续范围。');
    this.store.continuity.save(chatRootPolicyKind, t.id, {
      workspace: t.workspace,
      createdAt: t.createdAt,
      private: mode === 'private',
      owners,
      origin: endpoint(t.route),
    } satisfies RootPolicy);
  }
  policy(id: string, raw: unknown) {
    const input = policySchema.parse(raw);
    const l = this.link(id);
    if ((l.personal?.version ?? null) !== input.version) throw Error('本人入口已变更，请刷新。');
    const workspace =
      input.workspace === null
        ? undefined
        : sessionWorkspace(input.workspace, this.m.config.workspaces);
    return this.store.atomic(() => {
      if (l.personal?.workspace !== workspace) {
        for (const g of this.grants())
          if (g.link === id && g.personal) this.revoke(g.id, { version: g.version });
      }
      l.personal = workspace
        ? {
            workspace,
            approve: input.approve,
            version: l.personal?.workspace === workspace ? l.personal.version : code(),
          }
        : undefined;
      this.store.continuity.save('link', id, l);
      return l;
    });
  }
  enroll(route: Route, workspace: string) {
    if (!this.allowed(route) || route.platform === 'local')
      throw Error('本人账号未通过机器人验证。');
    const l = this.links().find((k) => sameChat(k.route, route));
    if (l?.personal) return l;
    const link = l ?? { id: randomUUID(), route: { ...route, thread: '' }, at: Date.now() };
    this.store.continuity.save('link', link.id, link);
    return this.policy(link.id, { workspace, version: null });
  }
  private denied(tree: Snapshot, n: Node, route: Route) {
    const seen = new Set<string>();
    for (let k: Node | undefined = n; k; k = k.parent ? tree.nodes.get(k.parent) : undefined) {
      if (seen.has(k.s.id)) return true;
      seen.add(k.s.id);
      const block = this.store.continuity.get<{ branch: boolean }>(
        chatDenialKind,
        hash([endpoint(route), k.s.id]),
      );
      if (k.policy?.private || (block && (k.s.id === n.s.id || block.branch))) return true;
    }
    return false;
  }
  private personalAccess(tree: Snapshot, n: Node, l?: Link, version = l?.personal?.version) {
    const p = n.policy;
    if (
      !p ||
      !l?.personal ||
      l.personal.version !== version ||
      p.workspace !== l.personal.workspace ||
      !p.owners.some((o) => o.link === l.id && o.version === version) ||
      this.denied(tree, n, l.route)
    )
      return false;
    // Check the entire path. A child returning from another directory cannot
    // tunnel through that directory into the opted-in branch.
    for (let k: Node | undefined = n; k; k = k.parent ? tree.nodes.get(k.parent) : undefined) {
      if (k.s.workspace !== p.workspace || endpoint(k.s.route) !== p.origin || !this.eligible(k))
        return false;
      if (!k.t?.parentId) return k.t?.id === n.t?.rootId;
    }
    return false;
  }
  // Use the live app identity as well as the account alias. Replacing a bot
  // must never make an invitation redeemable by the replacement bot.
  identity(route: Route) {
    const bot = this.m.config.channels.find((b) => b.id === route.account);
    if (bot?.type !== 'lark' || route.platform !== 'lark' || !bot.botOpenId || !this.allowed(route))
      return;
    return hash([bot.id, bot.botOpenId, bot.domain, route.conversation, route.sender]);
  }
  private invitationRoutes(tree: Snapshot) {
    const routes = new Map<string, { id: string; route: Route; name: string }>();
    for (const n of tree.nodes.values()) {
      const { s } = n;
      if (s.route.platform !== 'lark' || s.channelContext?.conversationType !== 'direct') continue;
      const route = { ...s.route, thread: '' },
        id = this.identity(route);
      if (!id || routes.has(id) || !this.valid(n)) continue;
      const name =
        this.m.config.channels.find((b) => b.id === route.account)?.displayName ?? route.account;
      routes.set(id, { id, route, name });
    }
    return routes;
  }
  private invitationRevision(n: Node) {
    // Progress may advance while confirmation is pending. Hold the identity and scope
    // fixed, then check the current execution state again on the confirmation card.
    return hash([
      n.s.id,
      n.s.route,
      n.s.workspace,
      n.s.currentStageId,
      n.s.agent,
      n.t?.id,
      n.parent,
      n.title,
      n.t?.objective,
      n.t?.criteria,
    ]);
  }
  invitationOptions() {
    const tree = this.tree();
    const targets = [...tree.nodes.values()]
      .filter((n) => n.t && n.s.route.platform === 'local' && this.eligible(n))
      .sort((a, b) => b.s.createdAt - a.s.createdAt)
      .map((n) => ({
        sid: n.s.id,
        key: 'task:' + n.t!.id,
        title: n.title,
        objective: n.t!.objective,
        createdAt: n.t!.createdAt,
        revision: this.invitationRevision(n),
      }));
    return { routes: [...this.invitationRoutes(tree).values()], targets };
  }
  private invitations() {
    return this.store.continuity
      .list<Invitation>('invitation')
      .filter((i) => i.expires > Date.now());
  }
  invite(raw: unknown) {
    const input = invitationSchema.parse(raw);
    return this.store.atomic(() => {
      const tree = this.tree(),
        target = this.resolveKey(tree, input.key);
      const chat = this.invitationRoutes(tree).get(input.route);
      if (
        !chat ||
        !this.approvable(tree, target, chat) ||
        input.revision !== this.invitationRevision(target)
      )
        throw Error('私聊或目标已变化，或已有授权。请重新选择。');
      const prev = this.invitations().find((i) => sameChat(i.route, chat.route));
      if (prev) {
        if (
          prev.identity === chat.id &&
          prev.sid === target.s.id &&
          prev.revision === input.revision
        )
          return prev;
        throw Error('这个私聊已有待领取邀请。请先撤销原邀请。');
      }
      const item: Invitation = {
        id: code(),
        identity: chat.id,
        route: chat.route,
        expires: Date.now() + 86400000,
        sid: target.s.id,
        title: target.title,
        revision: input.revision,
      };
      this.store.continuity.save('invitation', item.id, item);
      this.record(item.sid, '工作台', '已为指定飞书私聊准备单任务邀请，等待本人领取');
      return item;
    });
  }
  revokeInvitation(id: string) {
    const item = this.store.continuity.get<Invitation>('invitation', id);
    if (!item) throw Error('邀请已领取或失效。请刷新查看任务授权。');
    this.store.continuity.delete('invitation', id);
    this.record(item.sid, '工作台', '已撤销未领取的飞书邀请');
    return { ok: true };
  }
  invitedNode(tree: Snapshot, msg: Incoming): Node | undefined {
    if (
      !privateInput(msg) ||
      msg.route.platform !== 'lark' ||
      msg.route.thread ||
      msg.quoted ||
      msg.unresolvedQuote ||
      msg.sessionAnchor ||
      msg.requiresExistingSession
    )
      return;
    const item = this.invitations().find((i) => sameChat(i.route, msg.route));
    if (
      !item ||
      item.identity !== this.identity(msg.route) ||
      !this.invitationRoutes(tree).has(item.identity)
    )
      return;
    const n = tree.nodes.get(item.sid);
    if (!n || item.revision !== this.invitationRevision(n) || !this.approvable(tree, n, item))
      return;
    return { ...n, invitation: item };
  }
  redeem(n: Node, msg: Incoming) {
    const item = n.invitation!;
    const link = this.links().find((l) => sameChat(l.route, msg.route)) ?? {
      id: randomUUID(),
      route: item.route,
      identity: item.identity,
      at: Date.now(),
    };
    this.store.continuity.save('link', link.id, link);
    const grant = this.grantNode(n, link, true);
    this.store.continuity.delete('invitation', item.id);
    // A prepared invitation supersedes the unpaired chat's outstanding request.
    const prior = this.currentVerification(msg);
    if (prior?.state === 'pending') this.store.continuity.delete('verification', prior.id);
    this.record(n.s.id, msg.route.platform, '本人已领取单任务邀请，仅可查看和补充');
    return grant;
  }
  candidates(tree: Snapshot, msg: Incoming, visible: Node[]) {
    const l = this.links().find((v) => sameChat(v.route, msg.route));
    const invited = this.invitedNode(tree, msg);
    const rows = invited ? [...visible, invited] : visible;
    if (!l?.personal) return rows;
    const ids = new Set(rows.map((n) => n.s.id));
    return [
      ...rows,
      ...[...tree.nodes.values()]
        .filter((n) => !ids.has(n.s.id) && this.personalAccess(tree, n, l))
        .map((n) => ({ ...n, owner: l })),
    ];
  }
  grantNode(n: Node, l: Link, discover: boolean) {
    const grant: Grant = {
      id: code(),
      link: l.id,
      scope: 'node',
      future: false,
      rights: ['send'],
      notify: false,
      discover,
      anchor: n.s.id,
      members: [n.s.id],
      excluded: [],
      workspace: n.s.workspace,
      origin: endpoint(n.s.route),
      active: !discover,
      since: Date.now(),
      version: 1,
      ...(discover ? { requested: true } : { personal: l.personal!.version }),
    };
    this.store.continuity.save('grant', grant.id, grant);
    return grant;
  }
  verification(id: string) {
    const v = this.store.continuity.get<Verification>('verification', id);
    if (!v || v.expires <= Date.now() || !this.allowed(v.route))
      throw Error('验证请求已失效，请重新申请。');
    return v;
  }
  private existingTargets(tree: Snapshot, v: Pick<Verification, 'route' | 'id'>) {
    return new Set(
      this.visible(tree, { route: v.route, text: '', id: v.id, direct: true }).map((k) => k.s.id),
    );
  }
  private approvable(
    tree: Snapshot,
    n: Node,
    v: Pick<Verification, 'route' | 'id'>,
    existing = this.existingTargets(tree, v),
  ) {
    return (
      n.s.route.platform === 'local' &&
      !!n.t &&
      this.eligible(n) &&
      !this.denied(tree, n, v.route) &&
      !existing.has(n.s.id)
    );
  }
  targets(id: string) {
    const v = this.verification(id);
    if (v.state !== 'pending') throw Error('该申请已处理，请刷新。');
    const tree = this.tree();
    const existing = this.existingTargets(tree, v);
    return [...tree.nodes.values()]
      .filter((n) => this.approvable(tree, n, v, existing))
      .sort((a, b) => b.s.createdAt - a.s.createdAt)
      .map((n) => ({
        sid: n.s.id,
        key: 'session:' + n.s.id,
        title: n.title,
        objective: n.t?.objective ?? '',
        createdAt: n.s.createdAt,
      }));
  }
  decide(id: string, raw: unknown, by = '工作台') {
    const data = decisionSchema.parse(raw);
    return this.store.atomic(() => {
      const v = this.verification(id);
      if (
        v.state !== 'pending' ||
        data.sender !== v.route.sender ||
        data.conversation !== v.route.conversation ||
        data.phrase !== v.phrase
      )
        throw Error('申请已处理或验证信息不匹配。');
      if (data.key) {
        const tree = this.tree(),
          n = this.resolveKey(tree, data.key);
        if (!this.approvable(tree, n, v)) throw Error('无法批准此节点，请检查任务范围及已有权限。');
        const link = this.links().find((l) => sameChat(l.route, v.route)) ?? {
          id: randomUUID(),
          at: Date.now(),
          route: { ...v.route, thread: '' },
        };
        this.store.continuity.save('link', link.id, link);
        const g = this.grantNode(n, link, true);
        v.sid = n.s.id;
        v.grant = g.id;
        v.state = 'approved';
        this.record(n.s.id, by, '已验证本人私聊，仅允许查找此节点并确认接手');
      } else v.state = 'denied';
      this.store.continuity.save('verification', id, v);
      return { state: v.state };
    });
  }
  request(msg: Incoming, query: string) {
    const old = this.store.continuity
      .list<Verification>('verification')
      .find(
        (v) =>
          v.state === 'pending' &&
          v.expires > Date.now() &&
          routeKey(v.route) === routeKey(msg.route),
      );
    if (old && old.query !== query)
      return this.waiting(old, '已有一项待验证请求，请先处理或取消。');
    const v: Verification = old ?? {
      route: msg.route,
      id: code(),
      at: Date.now(),
      expires: Date.now() + lifetime,
      query,
      state: 'pending',
      phrase: '云帆 ' + code().slice(-6).toUpperCase(),
    };
    this.store.continuity.save('verification', v.id, v);
    return this.waiting(v);
  }
  private approvers(route: Route) {
    return this.links()
      .filter((l) => l.personal?.approve && !sameChat(l.route, route))
      .flatMap((l) => {
        const bot = this.m.config.channels.find(
          (b) => b.id === l.route.account && b.type === l.route.platform,
        );
        if (!bot) return [];
        const platform = { lark: '飞书', dingtalk: '钉钉', wechat: '微信', wecom: '企微' }[
          bot.type
        ];
        return [platform + '「' + (bot.displayName || bot.id) + '」'];
      });
  }
  waiting(v: Verification, notice = '申请已提交，等待管理员确认') {
    const available = this.approvers(v.route);
    const remaining = Math.max(0, Math.ceil((v.expires - Date.now()) / 1000));
    const text = [
      notice,
      '还未接手任务。申请剩余 ' + Math.floor(remaining / 60) + ' 分 ' + (remaining % 60) + ' 秒。',
      ...(!available.length
        ? ['当前没有可验证的第二个私聊，无需切换机器人。']
        : [
            '可用的验证入口 · ' + available.join('、'),
            '在已登记的上述私聊中发送 /tab work verify ' + v.id,
          ]),
      '可请工作台管理员打开「聊天接续 → 待验证」，核对对照短语并选择一项任务。',
      '对照短语 · ' + v.phrase,
      '批准后点「查看申请状态」，或在这里发“查看申请”。',
    ];
    return card(
      text.join('\n'),
      button('查看申请状态', 'check ' + v.id),
      button('取消申请', 'withdraw ' + v.id),
    );
  }
  currentVerification(msg: Incoming) {
    return this.store.continuity
      .list<Verification>('verification')
      .find((v) => v.expires > Date.now() && routeKey(v.route) === routeKey(msg.route));
  }
  // The second private endpoint must be explicitly delegated and the requester
  // must share the request number out of band. No broadcast of approval prompts.
  review(tree: Snapshot, msg: Incoming, id: string, command: string) {
    const l = this.links().find((k) => sameChat(k.route, msg.route));
    if (!l?.personal?.approve) throw Error('当前私聊没有独立验证权限。');
    if (!id) return card('请发送 /tab work verify 申请编号，核对发起申请的私聊中的对照短语。');
    const v = this.verification(id);
    if (v.state !== 'pending' || sameChat(v.route, msg.route))
      throw Error('无法确认自己的申请或已处理的申请。');
    const details = [
      '核对申请 · ' + new Date(v.at).toLocaleString('zh-CN'),
      (this.m.config.channels.find((bot) => bot.id === v.route.account)?.displayName || '机器人') +
        ' · 用户尾号 ' +
        v.route.sender.slice(-6) +
        ' · 私聊尾号 ' +
        v.route.conversation.slice(-6),
      '对照短语 ' + v.phrase,
      '申请描述（仅作线索） ' + clues(v.query).terms.slice(0, 90),
      '仅允许查看和补充一个节点，不推送。',
    ].join('\n');
    const decision = {
      sender: v.route.sender,
      conversation: v.route.conversation,
      phrase: v.phrase,
    };
    if (command === 'deny') {
      this.decide(id, decision, msg.route.platform);
      return card('已拒绝该申请。');
    }
    const workspace = l.personal.workspace;
    if (command.startsWith('allow ')) {
      const token = command.slice(6);
      const a = this.store.continuity.get<Ticket>('review', token);
      const n = a && tree.nodes.get(a.sid);
      if (
        !a ||
        !n ||
        a.actor !== routeKey(msg.route) ||
        a.data !== id ||
        a.expires <= Date.now() ||
        n.s.workspace !== workspace ||
        a.op !== l.personal.version ||
        a.fingerprint !== fingerprint(tree, n, 'claim')
      )
        throw Error('申请或目标变化，请重新核对。');
      this.decide(id, { ...decision, key: 'session:' + n.s.id }, msg.route.platform);
      return card('已批准此任务。请申请人回到原私聊，点「查看申请状态」或发送“查看申请”。');
    }
    const deny = button('拒绝申请', 'verify ' + id + ' deny');
    const rows = command
      ? [...tree.nodes.values()].filter(
          (n) =>
            n.s.workspace === workspace &&
            (n.title === command ||
              (/^[a-f0-9-]{8,36}$/.test(command) && n.s.id.startsWith(command))) &&
            this.approvable(tree, n, v),
        )
      : [];
    if (!rows.length)
      return card(
        details + '\n在本工作区指定目标\n/tab work verify ' + id + ' 完整标题或节点码',
        deny,
      );
    const actions = rows.slice(0, 3).map((n) => {
      const token = code();
      this.store.continuity.save('review', token, {
        sid: n.s.id,
        actor: routeKey(msg.route),
        data: id,
        expires: Date.now() + 300000,
        op: l.personal!.version,
        fingerprint: fingerprint(tree, n, 'claim'),
      } satisfies Ticket);
      return button('批准 · ' + n.s.id.slice(0, 8), 'verify ' + id + ' allow ' + token);
    });
    return card(
      details +
        '\n' +
        rows
          .slice(0, 3)
          .map(
            (n) =>
              title(n) +
              ' · ' +
              n.s.id.slice(0, 8) +
              ' · ' +
              new Date(n.s.createdAt).toLocaleString('zh-CN'),
          )
          .join('\n'),
      ...actions,
      deny,
    );
  }

  focus(msg: Incoming) {
    return this.store.continuity.get<Focus>('focus', hash(routeKey(msg.route)));
  }
  focusRevision(n: Node) {
    const t = n.t ? this.store.taskRecord(n.t.id) : undefined;
    return hash([
      t?.objective,
      t?.revision,
      t?.lastActionAt,
      n.s.settingsRevision,
      n.s.workspace,
      n.s.agent,
      n.s.executionRevision,
    ]);
  }
}
