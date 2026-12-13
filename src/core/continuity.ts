import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { LarkTaskBindings, type LarkBinding } from './lark-task-bindings.js';
import type { GroupTarget } from './lark-group-takeover.js';
import { z } from 'zod';
import {
  clues,
  clearMatch,
  normalize,
  wantsTakeover,
  intent,
  ordinal,
  privateInput,
  rank,
  type Verification,
  type Invitation,
  type Offer as SavedOffer,
  type Link,
  type RootPolicy,
  type Focus,
} from './chat-takeover.js';
import { sessionWorkspace } from './session-workspace.js';
import type { Manager } from './manager.js';
import {
  agentKind,
  routeKey,
  type Incoming,
  type Route,
  type Session,
  type ManagementButton,
  type Channel,
} from './types.js';
import { sameChat } from './virtual-sessions.js';
import { taskStateNames, type TaskJob, type TaskRecord } from './task-model.js';
import { agentSettingsSchema } from './session-settings.js';

const code = () => randomBytes(8).toString('hex');
const hash = (data: unknown) => createHash('sha256').update(JSON.stringify(data)).digest('hex');
const endpoint = (r: Route) => routeKey({ ...r, thread: '' });
const lifetime = 10 * 60_000;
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
const names = {
  send: '补充',
  child: '拆分',
  report: '回传',
  approve: '审批与答题',
  settings: '设置与接力',
  control: '暂停与取消',
};
const rights = z.enum(['send', 'child', 'approve', 'report', 'settings', 'control']);
type Right = z.infer<typeof rights>;

type Challenge = { id: string; account: string; expires: number; proof?: Route };
const entrySchema = z
  .object({
    link: z.string(),
    scope: z.enum(['node', 'branch', 'tree']),
    future: z.boolean(),
    rights: z.array(rights).max(6),
    discover: z.boolean(),
    notify: z.boolean(),
  })
  .strict();
type Grant = z.infer<typeof entrySchema> & {
  id: string;
  anchor: string;
  members: string[];
  excluded: string[];
  active: boolean;
  activeRoots?: string[];
  version: number;
  workspace: string;
  origin: string;
  since: number;
  personal?: string;
  requested?: boolean;
};
type Node = {
  s: Session;
  t?: TaskRecord;
  parent?: string;
  title: string;
  grant?: Grant;
  original?: boolean;
  policy?: RootPolicy;
  owner?: Link;
  invitation?: Invitation;
};
type Snapshot = { nodes: Map<string, Node>; byTask: Map<string, Node> };
type Card = { text: string; buttons: ManagementButton[] };
type Ticket = {
  sid: string;
  actor: string;
  op: string;
  data: string;
  expires: number;
  fingerprint: string;
};
// Only a Feishu private conversation can opt into direct, numbered selection.
// Legacy slash commands and other channels keep their explicit preview.
type Offer = SavedOffer & { flow?: 'find' | 'list' | 'web' | 'children' };
type Choice = {
  expires: number;
  id?: string;
  positions?: number[];
  closedUntil?: number;
  more?: boolean;
  previous?: boolean;
};
type Activity = { id: string; at: number; sid: string; actor: string; summary: string };
type Notice = {
  id: string;
  sid: string;
  grant: string;
  version: number;
  at: number;
  text: string;
  request?: string;
  once?: boolean;
  state: 'pending' | 'sending' | 'sent' | 'unconfirmed' | 'cancelled' | 'offline';
};
const button = (label: string, command: string): ManagementButton => ({
  label: label.slice(0, 32),
  command: '/tab work' + (command ? ' ' + command : ''),
});
const card = (text: string, ...buttons: ManagementButton[]): Card => ({ text, buttons });
const title = (n: Node) => n.title.replace(/[\r\n]/g, ' ').slice(0, 60);
function under(tree: Snapshot, n: Node, anchor: string) {
  const seen = new Set<string>();
  for (
    let p: Node | undefined = n;
    p && !seen.has(p.s.id);
    p = p.parent ? tree.nodes.get(p.parent) : undefined
  ) {
    if (p.s.id === anchor) return true;
    seen.add(p.s.id);
  }
  return false;
}
function path(visible: Node[], n: Node) {
  if (n.invitation) return title(n);
  const names: string[] = [],
    seen = new Set<string>();
  for (
    let p: Node | undefined = n;
    p && !seen.has(p.s.id);
    p = visible.find((k) => !k.invitation && k.s.id === p?.parent)
  ) {
    names.unshift(title(p));
    seen.add(p.s.id);
  }
  return names.join(' / ');
}

// A link is the verified private endpoint of this instance's owner. It never replaces
// Session.route, which is also used for task tools, acceptance and native approvals.
export class TaskContinuity {
  private store;
  readonly larkBindings: LarkTaskBindings;
  private drafts = new Map<
    string,
    {
      expires: number;
      sid: string;
      nodeKey: string;
      entry: z.infer<typeof entrySchema>;
      signature: string;
    }
  >();
  private draining = false;
  private stopped = false;
  constructor(
    private m: Manager,
    private allowed: (r: Route) => boolean,
    private newRoot: (msg: Incoming, objective: string) => Promise<void>,
    private deliver: (target: Incoming, card: Card) => Promise<void>,
    channel: (account: string) => Channel | undefined,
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
    for (const n of this.store.continuityList<Notice>('notice')) {
      if (n.state === 'sending')
        this.store.continuitySave('notice', n.id, { ...n, state: 'unconfirmed' });
    }
    this.prune();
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
    return hash([this.fingerprint(tree, n, 'claim'), n.owner?.id, n.grant?.link]);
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
      this.store.continuitySave('grant', g.id, {
        ...g,
        active: true,
        since: Date.now(),
        version: g.version + 1,
      });
    return g.id;
  }
  private searchable(rows: Node[]) {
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
    if (!this.allowed(dm) || this.stopped) throw Error('入口已失效。');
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
        status: this.status(n),
        created: match.created,
        version,
        clear: clearMatch(match, q),
      };
    });
  }
  private boundNode(b: LarkBinding) {
    const tree = this.tree();
    const n = this.visible(tree, { id: '', text: '', route: b.owner, direct: true }).find(
      (n) => n.s.id === b.sid && n.grant?.id === b.grant && this.permits(n, 'send'),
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
      status: this.status(n),
      version: this.fingerprint(tree, n, 'send'),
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
    return this.submit(match.tree, [match.n], msg, match.n, msg.text, confirmed, false, b.id).text;
  }
  private prune() {
    const now = Date.now();
    for (const k of [
      'challenge',
      'ticket',
      'form',
      'offer',
      'verification',
      'review',
      'choosing',
      'group-review',
      'lark-creating',
      'lark-topic-menu',
      'lark-append',
    ])
      this.store.continuityPrune(k, now - lifetime);
    this.store.continuityPrune('invitation', now - 86400000);
    for (const k of ['activity', 'notice', 'receipt'])
      this.store.continuityPrune(k, now - 30 * 86400_000);
    for (const [id, x] of this.drafts) if (x.expires < now) this.drafts.delete(id);
  }
  private tree(): Snapshot {
    const sessions = this.store.list(),
      tasks = this.store.taskRecords(),
      byTask = new Map<string, Node>(),
      nodes = new Map<string, Node>();
    const bySession = new Map(tasks.map((t) => [t.sessionId, t]));
    for (const s of sessions) {
      const t = bySession.get(s.id);
      const n: Node = {
        s,
        t,
        policy: t ? this.store.continuityGet<RootPolicy>(chatRootPolicyKind, t.rootId) : undefined,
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
  private links() {
    return this.store
      .continuityList<Link>('link')
      .filter(
        (l) => this.allowed(l.route) && (!l.identity || l.identity === this.identity(l.route)),
      );
  }
  private grants() {
    return this.store.continuityList<Grant>('grant');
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
      requests: this.store
        .continuityList<Verification>('verification')
        .filter((v) => v.state === 'pending' && v.expires > Date.now() && this.allowed(v.route)),
      entries: this.grants().map(grantView),
      challenges: this.store
        .continuityList<Challenge>('challenge')
        .filter((c) => c.expires > Date.now()),
      activity: this.store.continuityList<Activity>('activity', 80).map((event) => ({
        ...event,
        summary: legacyActivityLabels.get(event.summary) ?? event.summary,
      })),
      deliveries: this.store
        .continuityList<Notice>('notice', 30)
        .map(({ id, sid, at, state, grant }) => ({ id, sid, at, state, grant })),
    };
  }
  pair(raw: unknown) {
    this.prune();
    const { account } = z
      .object({ account: z.string().min(1) })
      .strict()
      .parse(raw);
    if (!this.m.config.channels.some((c) => c.id === account)) throw Error('机器人不存在');
    const id = code(),
      challenge: Challenge = { id, account, expires: Date.now() + lifetime };
    this.store.continuitySave('challenge', id, challenge);
    return { ...challenge, command: '/tab work pair ' + id };
  }
  private challenge(id: string) {
    const c = this.store.continuityGet<Challenge>('challenge', id);
    if (!c || c.expires <= Date.now()) throw Error('配对已失效，请在工作台重新发起。');
    return c;
  }
  confirm(id: string, raw: unknown) {
    const c = this.challenge(id),
      proof = c.proof;
    const { sender, conversation } = z
      .object({ sender: z.string(), conversation: z.string() })
      .strict()
      .parse(raw);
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
      this.store.continuitySave('link', link.id, link);
      this.store.continuitySave('challenge', id, undefined);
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
  private eligible(n: Node) {
    // Only local tasks or explicitly paired original private chats can be shared.
    return (
      !n.policy?.private &&
      this.valid(n) &&
      (n.s.route.platform === 'local' ||
        (n.s.channelContext?.conversationType === 'direct' &&
          this.links().some((l) => sameChat(l.route, n.s.route))))
    );
  }
  private covers(tree: Snapshot, g: Grant, n: Node) {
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
  private active(tree: Snapshot, g: Grant, n: Node) {
    return g.active || !!g.activeRoots?.some((sid) => under(tree, n, sid));
  }
  // The workbench uses the same checks as message routing. A verified
  // conversation can remain authorized after its short-lived focus expires.
  private focusState(n: Node, f: Focus | undefined) {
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
    const focus = this.store.continuityGet<Focus>('focus', hash(routeKey(link.route)));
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
  private prepare(tree: Snapshot, key: string, entry: z.infer<typeof entrySchema>) {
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
    const { token } = z.object({ token: z.string() }).strict().parse(raw);
    const prior = this.store.continuityGet<Grant>('grant', token);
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
    this.store.continuitySave('grant', grant.id, grant);
    this.drafts.delete(token);
    this.record(grant.anchor, '工作台', grant.active ? '已接入私聊' : '已允许私聊查找');
    if (grant.active) this.notice(grant.anchor, '已接入任务，可从此处继续。', undefined, grant.id);
    return grant;
  }
  checkLink(id: string) {
    this.link(id);
  }
  discover(sid: string, link: string) {
    if (this.store.continuityGet('created', sid)) return;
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
    this.store.continuitySave('created', sid, { link });
  }
  revoke(id: string, raw: unknown) {
    const { version, exclude } = z
      .object({ version: z.number().int(), exclude: z.string().uuid().optional() })
      .strict()
      .parse(raw);
    const g = this.grants().find((v) => v.id === id);
    if (!g || g.version !== version) throw Error('授权已变更，请刷新。');
    if (exclude && exclude !== g.anchor) {
      const tree = this.tree(),
        n = tree.nodes.get(exclude);
      if (!n || !this.covers(tree, g, n)) throw Error('节点不在该范围内。');
      g.excluded.push(exclude);
      this.store.continuitySave('grant', id, { ...g, version: version + 1 });
    } else this.store.continuitySave('grant', id, undefined);
    const link = this.store.continuityGet<Link>('link', g.link);
    if (link)
      this.store.continuitySave(chatDenialKind, hash([endpoint(link.route), exclude ?? g.anchor]), {
        branch: !!exclude || g.scope !== 'node',
      });
    this.record(g.anchor, '工作台', exclude ? '已移除此分支的聊天权限' : '已撤销聊天入口');
    return { ok: true };
  }
  unlink(id: string) {
    const link = this.store.continuityGet<Link>('link', id);
    if (!link) throw Error('关联已失效');
    this.store.atomic(() => {
      for (const g of this.grants())
        if (g.link === id || g.origin === endpoint(link.route))
          this.revoke(g.id, { version: g.version });
      this.store.continuitySave('link', id, undefined);
      for (const i of this.invitations())
        if (sameChat(i.route, link.route)) this.store.continuitySave('invitation', i.id, undefined);
      for (const v of this.store.continuityList<Verification>('verification'))
        if (sameChat(v.route, link.route))
          this.store.continuitySave('verification', v.id, undefined);
    });
    return { ok: true };
  }
  record(sid: string, actor: string, summary: string) {
    const id = randomUUID();
    this.store.continuitySave('activity', id, { sid, actor, summary, id, at: Date.now() });
  }
  private visible(tree: Snapshot, msg: Incoming) {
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
  private permits(n: Node, right: Right) {
    return !!n.original || !!(n.grant?.active && n.grant.rights.includes(right));
  }
  private require(n: Node, right: Right) {
    if (!this.permits(n, right)) throw Error('此入口未获该操作权限，请在工作台核对。');
  }
  private status(n: Node) {
    if (n.grant && !n.grant.active) return '可接续';
    const req = this.m.interactions().find((r) => r.sessionId === n.s.id);
    if (req) return req.kind === 'approval' ? '待审批' : '待回答';
    if (n.s.status === 'running') return '执行中';
    if (n.s.status === 'error') return '执行异常';
    if (n.t?.deferred) return '尚未启动';
    if (n.t?.state === 'review' && n.t.parentId) {
      const t = n.t;
      const job = this.store
        .taskJobs()
        .find(
          (j) =>
            j.parentReport?.sessionId === n.s.id &&
            j.parentReport?.kind === 'report' &&
            j.parentReport.version === t.revision &&
            j.state !== 'cancelled',
        );
      if (!job) return '待回传';
      const parent = this.store.taskRecord(n.t.parentId);
      if (parent?.deferred) return '等待启动父任务';
      if (parent?.state === 'paused') return '父任务已暂停';
      if (job.state === 'pending') return '回传已排队';
      return '待父任务验收';
    }
    return n.t ? taskStateNames[n.t.state] : '待继续';
  }
  notice(sid: string, text: string, request?: string, only?: string, once?: string) {
    const grants = this.grants().filter(
      (g) =>
        (g.notify || once === g.id) &&
        (!only || only === g.id) &&
        (!request || g.rights.includes('approve')),
    );
    if (!grants.length || this.stopped) return;
    const tree = this.tree(),
      n = tree.nodes.get(sid);
    if (!n || !this.eligible(n)) return;
    for (const g of grants) {
      if (!this.covers(tree, g, n) || !this.active(tree, g, n)) continue;
      const id = randomUUID();
      this.store.continuitySave('notice', id, {
        id,
        sid,
        grant: g.id,
        version: g.version,
        at: Date.now(),
        text,
        request,
        once: g.id === once,
        state: 'pending',
      } satisfies Notice);
    }
    this.kick();
  }
  private drainJob?: Promise<void>;
  kick() {
    if (this.draining || this.stopped) return;
    this.draining = true;
    this.drainJob = Promise.resolve()
      .then(async () => {
        for (;;) {
          if (this.stopped) return;
          const a = this.store
            .continuityList<Notice>('notice')
            .reverse()
            .find((x) => x.state === 'pending');
          if (!a) return;
          const save = (state: Notice['state']) =>
            this.store.continuitySave('notice', a.id, { ...a, state });
          const g = this.grants().find(
            (g) => g.id === a.grant && g.version === a.version && (g.notify || a.once),
          );
          const link = g && this.links().find((l) => l.id === g.link);
          const tree = this.tree(),
            n = tree.nodes.get(a.sid);
          if (
            !g ||
            !link ||
            !n ||
            !this.eligible(n) ||
            !this.active(tree, g, n) ||
            !this.covers(tree, g, n) ||
            a.at < Date.now() - 86400_000 ||
            (a.request &&
              !this.m.interactions().some((r) => r.sessionId === a.sid && r.id === a.request))
          ) {
            save('cancelled');
            continue;
          }
          const to: Incoming = { route: link.route, id: a.id, direct: true, text: '' };
          const short = this.short(this.visible(tree, to), n);
          save('sending');
          try {
            await this.deliver(
              to,
              card(
                title(n) + ' · ' + this.status(n) + '\n' + a.text,
                button('打开任务', 'open ' + short),
                button('待我处理', 'pending'),
              ),
            );
            save('sent');
          } catch (e) {
            save(e instanceof Error && e.message === 'offline' ? 'offline' : 'unconfirmed');
          }
        }
      })
      .catch(() => console.error('聊天提醒投递异常，请检查投递记录。'))
      .finally(() => {
        this.draining = false;
      });
  }
  async close() {
    this.stopped = true;
    await this.drainJob;
  }
  private short(rows: Node[], n: Node) {
    const short = n.s.id.slice(0, 8);
    return rows.filter((k) => k.s.id.startsWith(short)).length === 1 ? short : n.s.id;
  }
  private fingerprint(tree: Snapshot, n: Node, op: string) {
    const impact = [
      'pause',
      'resume',
      'cancel',
      'claim',
      'child',
      'send',
      'send-once',
      'draft',
      'once',
      'branch',
    ].includes(op);
    return hash([
      n.s.id,
      n.s.route,
      n.s.workspace,
      n.s.currentStageId,
      n.s.settingsRevision,
      n.s.executionRevision,
      n.title,
      n.t?.objective,
      n.owner?.personal?.version,
      n.invitation?.id,
      n.s.agent,
      n.grant?.id,
      n.grant?.version,
      n.grant?.active,
      n.t?.revision,
      n.t?.lastActionAt,
      n.t?.state,
      n.t?.deferred,
      n.t?.progress?.at,
      n.parent,
      impact
        ? [...tree.nodes.values()]
            .filter((k) => under(tree, k, n.s.id) || under(tree, n, k.s.id))
            .map((k) => [k.s.id, k.parent, k.t?.state, k.t?.revision, k.s.status])
            .sort()
        : null,
    ]);
  }
  private action(tree: Snapshot, msg: Incoming, n: Node, label: string, op: string, data = '') {
    const token = code(),
      a: Ticket = {
        sid: n.s.id,
        actor: routeKey(msg.route),
        op,
        data,
        expires: Date.now() + lifetime,
        fingerprint: this.fingerprint(tree, n, op),
      };
    this.store.continuitySave('ticket', token, a);
    return button(label, 'confirm ' + token);
  }
  private form(
    tree: Snapshot,
    msg: Incoming,
    op: string,
    label: string,
    n?: Node,
    draft?: string,
  ): ManagementButton[] {
    if (msg.route.platform !== 'lark') return [];
    const token = code();
    this.store.continuitySave('form', token, {
      sid: n?.s.id ?? '',
      actor: routeKey(msg.route),
      op,
      data: '',
      expires: Date.now() + lifetime,
      fingerprint: n ? this.fingerprint(tree, n, op) : '',
    } satisfies Ticket);
    return [{ ...button(label, 'compose ' + token), ...(draft ? { draft } : {}) }];
  }
  private page(rows: Node[], page: number, op: string, msg: Incoming) {
    const size = msg.route.platform === 'wecom' ? 2 : 5;
    const max = Math.max(1, Math.ceil(rows.length / size));
    const index = Math.max(1, Math.min(max, Number.isSafeInteger(page) ? page : 1));
    const items = rows.slice((index - 1) * size, index * size);
    const nav: ManagementButton[] = [];
    if (index > 1) nav.push(button('上一页', op + ' ' + (index - 1)));
    if (index < max) nav.push(button('下一页', op + ' ' + (index + 1)));
    return { items, nav, footer: max > 1 ? ' · ' + index + '/' + max : '' };
  }
  private find(rows: Node[], key: string) {
    const matches = rows.filter((r) => /^[a-f0-9-]{6,36}$/.test(key) && r.s.id.startsWith(key));
    if (matches.length !== 1) throw Error('找不到唯一的可用节点，请用 /tab work 重新选择。');
    return matches[0]!;
  }
  private show(rows: Node[], n: Node, tree: Snapshot, msg: Incoming, page = 1) {
    const id = this.short(rows, n),
      label = path(rows, n);
    if (n.grant && !n.grant.active) {
      const g = n.grant;
      const anchor = n;
      const affected = rows.filter((k) => k.grant?.id === g.id && under(tree, k, n.s.id));
      const children = this.page(
        affected.filter((k) => k.parent === n.s.id),
        page,
        'open ' + id,
        msg,
      );
      const rightsNames = {
        send: '补充',
        child: '拆分',
        report: '回传',
        approve: '审批与答题',
        settings: '设置与接力',
        control: '暂停与取消',
      };
      return card(
        '接手「' +
          title(anchor) +
          '」 · ' +
          affected.length +
          ' 个节点' +
          (g.future ? '，含未来下级' : '') +
          '\n' +
          ['查看', ...g.rights.map((r) => rightsNames[r])].join(' · ') +
          (anchor.s.route.platform === 'local' ? '' : '\n执行结果仍会发回原私聊。') +
          '\n确认只开放入口，不启动执行。',
        this.action(tree, msg, anchor, '确认接手', 'claim'),
        ...children.items.map((k) => button('仅查看 · ' + title(k), 'open ' + this.short(rows, k))),
        ...children.nav,
        button('返回目录', ''),
      );
    }
    const children = rows.filter((k) => k.parent === n.s.id),
      parent = rows.find((k) => k.s.id === n.parent);
    const { items, nav, footer } = this.page(children, page, 'open ' + id, msg);
    const status = this.status(n),
      latest = this.store.latestEvent(n.s.id, 'response');
    const pending = this.m.interactions().filter((r) => r.sessionId === n.s.id);
    const notes = [
      label + '  ·  ' + id,
      n.s.agent + ' · ' + (n.s.settings?.model ?? '默认模型') + ' · ' + status,
      n.t?.objective ? '目标  ' + n.t.objective.slice(0, 320) : '',
      n.t?.result
        ? '成果 v' + n.t.revision + '  ' + n.t.result.summary.slice(0, 400)
        : n.t?.progress
          ? '进度  ' + n.t.progress.summary.slice(0, 400)
          : '',
      latest && (!n.grant || latest.at >= n.grant.since)
        ? '最近回复  ' + latest.text.slice(0, 560)
        : '',
      children.length ? '\n下级任务' + footer : '',
      ...items.map((k) => '↳ ' + title(k) + ' · ' + this.status(k) + ' · ' + this.short(rows, k)),
    ].filter(Boolean);
    const buttons: ManagementButton[] = [];
    if (pending.length && this.permits(n, 'approve'))
      buttons.push(button('处理待办 · ' + pending.length, 'requests ' + id));
    if (
      n.t?.parentId &&
      (n.t.result || n.t.progress) &&
      this.permits(n, 'report') &&
      status !== '等待启动父任务'
    ) {
      buttons.push(
        this.action(
          tree,
          msg,
          n,
          n.t.result ? '交给上级验收 v' + n.t.revision : '汇报进度',
          'report',
        ),
      );
    }
    if (parent?.t?.deferred && status === '等待启动父任务' && this.permits(parent, 'send')) {
      notes.push('启动上级后将发送「请核验已回传的子任务成果」。');
      buttons.push(
        this.action(tree, msg, parent, '启动上级并核验', 'send', '请核验已回传的子任务成果'),
      );
    }
    buttons.push(
      ...items.map((k) => button('↳ ' + title(k), 'open ' + this.short(rows, k))),
      ...nav,
    );
    if (this.permits(n, 'send')) {
      buttons.unshift(button('补充要求', 'send ' + id));
      if (privateInput(msg)) {
        const f = this.focus(msg);
        const focused = f?.sid === n.s.id && f.expires > Date.now();
        buttons.splice(
          1,
          0,
          focused ? button('退出连续对话', 'exit') : button('在此任务连续对话', 'focus ' + id),
        );
        if (n.grant?.personal && n.grant.scope === 'node')
          buttons.push(button('接手当前分支', 'branch ' + id));
        if (n.grant?.personal || n.grant?.requested)
          buttons.push(button('通知设置', 'notify ' + id), button('移除本次接续', 'remove ' + id));
      }
    }
    if (this.permits(n, 'child') && (!n.grant || n.grant.future))
      buttons.push(button('新增子任务', 'child ' + id));
    if (this.permits(n, 'settings')) buttons.push(button('执行设置', 'settings ' + id));
    if (n.t && n.s.taskId && this.permits(n, 'control'))
      buttons.push(button('任务操作', 'control ' + id));
    if (parent) buttons.push(button('返回上级', 'open ' + this.short(rows, parent)));
    buttons.push(button('我的任务', ''));
    this.store.continuitySave('cursor', hash([endpoint(msg.route), n.s.id]), {
      at: Date.now(),
      event: this.store.lastEventId(n.s.id),
    });
    return card(notes.join('\n'), ...buttons);
  }
  private directory(rows: Node[], op: string, args: string[], msg: Incoming) {
    const pending = op === 'pending',
      q = op === 'search' ? args.join(' ').toLowerCase() : '';
    const concerns = (n: Node) =>
      [
        '待审批',
        '待回答',
        '待回传',
        '等待启动父任务',
        '父任务已暂停',
        '执行异常',
        '需处理',
        '待父任务验收',
      ].includes(this.status(n));
    const roots = rows.filter((n) =>
      pending
        ? concerns(n)
        : q
          ? title(n).toLowerCase().includes(q)
          : !rows.some((k) => k.s.id === n.parent),
    );
    const weight = (n: Node) =>
      this.m.interactions().some((r) => r.sessionId === n.s.id) ? 2 : concerns(n) ? 1 : 0;
    roots.sort((a, b) => weight(b) - weight(a) || b.s.updatedAt - a.s.updatedAt);
    const { items, nav, footer } = this.page(
      roots,
      Number(args[0]),
      pending ? 'pending' : 'list',
      msg,
    );
    const text = [
      (pending ? '待我处理' : '我的任务') + ' · ' + roots.length + footer,
      ...items.map((n) => {
        const cursor = this.store.continuityGet<{ event: number }>(
          'cursor',
          hash([endpoint(msg.route), n.s.id]),
        );
        const unread = cursor && cursor.event < this.store.lastEventId(n.s.id);
        return (
          path(rows, n) +
          ' · ' +
          this.status(n) +
          ' · ' +
          this.short(rows, n) +
          (unread ? ' · 有更新' : '')
        );
      }),
      !items.length
        ? pending
          ? '当前没有待办。'
          : '暂无可见任务。可在本人私聊中发送「接管 任务名称」或「关联工作台」。'
        : '',
      '搜索 /tab work search 关键词\n打开 /tab work open 节点码',
    ]
      .filter(Boolean)
      .join('\n');
    return card(
      text,
      ...items.map((n) => button(title(n), 'open ' + this.short(rows, n))),
      ...nav,
      pending ? button('我的任务', '') : button('待我处理', 'pending'),
      button('新建主任务', 'new'),
      ...(privateInput(msg)
        ? [
            button('查找工作台任务', 'takeover'),
            button('关联与申请状态', 'link'),
            ...(this.links().some((l) => sameChat(l.route, msg.route))
              ? [button('解除本人关联', 'unlink')]
              : []),
          ]
        : []),
    );
  }
  private impact(tree: Snapshot, n: Node, rows: Node[], children = false) {
    const affected = [...tree.nodes.values()].filter((k) =>
      children
        ? under(tree, k, n.s.id)
        : under(tree, n, k.s.id) && k.t && ['completed', 'review'].includes(k.t.state),
    );
    if (
      affected.some(
        (k) =>
          !rows.some((r) => r.s.id === k.s.id && this.permits(r, children ? 'control' : 'send')),
      )
    )
      throw Error('操作会影响当前入口范围外的任务，请到工作台核对。');
    return affected;
  }
  private async settings(
    tree: Snapshot,
    n: Node,
    msg: Incoming,
    id: string,
    op: string,
    text: string,
  ) {
    this.require(n, 'settings');
    const sid = n.s.id;
    if (op === 'settings') {
      const stage = this.m.relay.view(sid).stages.find((s) => s.state === 'preparing');
      if (stage) {
        const report = stage.report,
          buttons = [this.action(tree, msg, n, '取消接力', 'cancel-relay', stage.id)];
        if (report?.state === 'ready' && !stage.stale)
          buttons.unshift(
            this.action(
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
      const again = this.visible(this.tree(), msg).find((k) => k.s.id === sid);
      if (
        !again ||
        !this.permits(again, 'settings') ||
        again.s.currentStageId !== n.s.currentStageId
      )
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
        this.action(tree, msg, n, '保存设置', 'model', JSON.stringify(data)),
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
    this.require(n, 'approve');
    const requests = this.m
      .interactions()
      .filter((r) => r.sessionId === n.s.id && (!n.grant || r.createdAt >= n.grant.since));
    if (!requests.length)
      return card(
        '当前没有可操作的请求。授权前的待办请在原入口处理。',
        button('刷新', 'open ' + id),
      );
    const r = requests[0]!,
      buttons: ManagementButton[] = [];
    if (r.kind === 'approval') {
      for (const [op, label] of [
        ['allow', '允许一次'],
        ['deny', '拒绝'],
      ] as const) {
        if (!r.approvalOptions || r.approvalOptions.some((v) => v.id === op))
          buttons.push(this.action(tree, msg, n, label, op, r.id));
      }
    }
    const body = [
      title(n) + ' · ' + r.title,
      r.detail,
      r.approvalBoundary,
      r.approvalSections?.map((k) => k.label + ' ' + k.value).join('\n'),
      r.expiresAt ? '有效期至 ' + new Date(r.expiresAt).toLocaleString('zh-CN') : '',
      r.kind === 'question'
        ? JSON.stringify(r.questions) +
          '\n/tab work answer ' +
          id +
          ' ' +
          r.id +
          ' {"问题ID":["答案"]}'
        : '',
      '尚有 ' + requests.length + ' 项，处理后刷新',
    ]
      .filter(Boolean)
      .join('\n');
    return card(body, ...buttons, button('刷新待办', 'requests ' + id));
  }
  private async execute(token: string, tree: Snapshot, rows: Node[], msg: Incoming) {
    const a = this.store.continuityGet<Ticket>('ticket', token);
    if (!a || a.actor !== routeKey(msg.route) || a.expires < Date.now())
      throw Error('操作已过期或已处理，请重新打开任务。');
    const n = this.find(rows, a.sid),
      { op, data } = a,
      sid = n.s.id,
      g = n.grant;
    if (this.fingerprint(tree, n, op) !== a.fingerprint) {
      if (op === 'draft' || op === 'send' || op === 'send-once') {
        this.store.continuitySave('ticket', token, undefined);
        return this.recheck(tree, msg, n, data);
      }
      throw Error('任务或权限已更新，请重新查看后操作。');
    }
    this.store.continuitySave('ticket', token, undefined);
    let summary = '',
      target = sid;
    if (op === 'branch') {
      const [future, digest] = JSON.parse(data);
      return this.scope(tree, n, rows, msg, future, digest);
    }
    if (op === 'draft') {
      const result = this.submit(tree, rows, msg, n, data);
      if (this.focus(msg)?.sid === sid) this.startFocus(msg, n);
      return result;
    }
    if (op === 'remove' && g && (g.personal || g.requested)) {
      this.revoke(g.id, { version: g.version });
      return card('本次接续已移除，工作台和其他入口仍可使用。', button('我的任务', ''));
    }
    if (op === 'notify' && g && (g.personal || g.requested)) {
      this.store.continuitySave('grant', g.id, { ...g, notify: !g.notify, version: g.version + 1 });
      summary = g.notify ? '已关闭主动通知' : '已开启进展和获准的待办提醒';
    } else if (op === 'claim') {
      if (!g || g.active) throw Error('请重新打开目录。');
      this.store.continuitySave('grant', g.id, {
        ...g,
        active: g.anchor === sid,
        activeRoots: [...(g.activeRoots ?? []), sid],
        version: g.version + 1,
      });
      summary = '已接手，工作台仍可继续操作';
    } else if (op === 'send' || op === 'send-once') {
      return this.submit(tree, rows, msg, n, data, true, op === 'send-once');
    } else if (op === 'child') {
      this.require(n, 'child');
      this.impact(tree, n, rows);
      if (g && !g.future) throw Error('该入口不含未来下级，请在工作台调整范围。');
      const input = JSON.parse(data);
      this.m.tasks.adoptSession(sid);
      const child = await this.m.tasks.createChild(sid, { ...input, key: token, start: false });
      if (!child.sessionId) throw Error('节点尚未就绪。');
      target = child.sessionId;
      summary = '已在「' + title(n) + '」下创建「' + child.title + '」，等待首条要求';
    } else if (op === 'report') {
      this.require(n, 'report');
      if (!n.t?.parentId || !n.s.taskId) throw Error('没有可回传的父任务。');
      if (n.s.status === 'running' || this.m.relay.locked(sid)) throw Error('请等待本轮结束。');
      this.m.tasks.sendReport(sid);
      summary = '已登记回传 · ' + this.status(n);
    } else if (op === 'allow' || op === 'deny') {
      this.require(n, 'approve');
      const r = this.m
        .interactions()
        .find((r) => r.sessionId === sid && r.id === data && r.kind === 'approval');
      if (!r || (r.approvalOptions && !r.approvalOptions.some((v) => v.id === op)))
        throw Error('请求已处理、已过期或操作不可用。');
      this.m.answer(sid, data, { allow: op === 'allow' });
      summary = op === 'allow' ? '已允许一次' : '已拒绝';
    } else if (['pause', 'resume', 'cancel'].includes(op)) {
      this.require(n, 'control');
      this.impact(tree, n, rows, true);
      if (!n.s.taskId) throw Error('此节点未启用编排。');
      if (op === 'pause') this.m.tasks.pause(n.s.taskId);
      if (op === 'resume') this.m.tasks.resume(n.s.taskId);
      if (op === 'cancel') this.m.tasks.cancel(n.s.taskId);
      summary = '已提交任务操作 · ' + op;
    } else {
      this.require(n, 'settings');
      if (op === 'model') {
        this.m.settings.save(
          sid,
          agentSettingsSchema.parse(JSON.parse(data)),
          n.s.settingsRevision ?? 0,
        );
        summary = '已保存模型设置';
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
    this.require(n, 'send');
    const impact = this.impact(tree, n, rows);
    if (impact.length && !confirmed)
      return card(
        '追加工作会重新打开以下节点并使当前结论失效\n' +
          impact.map(title).join(' / ') +
          '\n' +
          text.slice(0, 320),
        this.action(tree, msg, n, '确认追加', once ? 'send-once' : 'send', text),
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
      ...(this.focus(msg)?.sid === n.s.id ? [button('退出连续对话', 'exit')] : []),
    );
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
    this.store.continuitySave(chatRootPolicyKind, t.id, {
      workspace: t.workspace,
      createdAt: t.createdAt,
      private: mode === 'private',
      owners,
      origin: endpoint(t.route),
    } satisfies RootPolicy);
  }
  policy(id: string, raw: unknown) {
    const input = z
      .object({
        workspace: z.string().min(1).nullable(),
        approve: z.boolean().default(false),
        version: z.string().nullable(),
      })
      .strict()
      .parse(raw);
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
      this.store.continuitySave('link', id, l);
      return l;
    });
  }
  enroll(route: Route, workspace: string) {
    if (!this.allowed(route) || route.platform === 'local')
      throw Error('本人账号未通过机器人验证。');
    const l = this.links().find((k) => sameChat(k.route, route));
    if (l?.personal) return l;
    const link = l ?? { id: randomUUID(), route: { ...route, thread: '' }, at: Date.now() };
    this.store.continuitySave('link', link.id, link);
    return this.policy(link.id, { workspace, version: null });
  }
  private denied(tree: Snapshot, n: Node, route: Route) {
    const seen = new Set<string>();
    for (let k: Node | undefined = n; k; k = k.parent ? tree.nodes.get(k.parent) : undefined) {
      if (seen.has(k.s.id)) return true;
      seen.add(k.s.id);
      const block = this.store.continuityGet<{ branch: boolean }>(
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
  private identity(route: Route) {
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
    return this.store
      .continuityList<Invitation>('invitation')
      .filter((i) => i.expires > Date.now());
  }
  invite(raw: unknown) {
    const input = z
      .object({ route: z.string().length(64), key: z.string(), revision: z.string().length(64) })
      .strict()
      .parse(raw);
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
      this.store.continuitySave('invitation', item.id, item);
      this.record(item.sid, '工作台', '已为指定飞书私聊准备单任务邀请，等待本人领取');
      return item;
    });
  }
  revokeInvitation(id: string) {
    const item = this.store.continuityGet<Invitation>('invitation', id);
    if (!item) throw Error('邀请已领取或失效。请刷新查看任务授权。');
    this.store.continuitySave('invitation', id, undefined);
    this.record(item.sid, '工作台', '已撤销未领取的飞书邀请');
    return { ok: true };
  }
  private invitedNode(tree: Snapshot, msg: Incoming): Node | undefined {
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
  private redeem(n: Node, msg: Incoming) {
    const item = n.invitation!;
    const link = this.links().find((l) => sameChat(l.route, msg.route)) ?? {
      id: randomUUID(),
      route: item.route,
      identity: item.identity,
      at: Date.now(),
    };
    this.store.continuitySave('link', link.id, link);
    const grant = this.grantNode(n, link, true);
    this.store.continuitySave('invitation', item.id, undefined);
    // A prepared invitation supersedes the unpaired chat's outstanding request.
    const prior = this.currentVerification(msg);
    if (prior?.state === 'pending') this.store.continuitySave('verification', prior.id, undefined);
    this.record(n.s.id, msg.route.platform, '本人已领取单任务邀请，仅可查看和补充');
    return grant;
  }
  private candidates(tree: Snapshot, msg: Incoming, visible: Node[]) {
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
  private grantNode(n: Node, l: Link, discover: boolean) {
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
    this.store.continuitySave('grant', grant.id, grant);
    return grant;
  }
  private verification(id: string) {
    const v = this.store.continuityGet<Verification>('verification', id);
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
    const data = z
      .object({
        sender: z.string(),
        conversation: z.string(),
        phrase: z.string(),
        key: z.string().optional(),
      })
      .strict()
      .parse(raw);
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
        this.store.continuitySave('link', link.id, link);
        const g = this.grantNode(n, link, true);
        v.sid = n.s.id;
        v.grant = g.id;
        v.state = 'approved';
        this.record(n.s.id, by, '已验证本人私聊，仅允许查找此节点并确认接手');
      } else v.state = 'denied';
      this.store.continuitySave('verification', id, v);
      return { state: v.state };
    });
  }
  private request(msg: Incoming, query: string) {
    const old = this.store
      .continuityList<Verification>('verification')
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
    this.store.continuitySave('verification', v.id, v);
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
  private waiting(v: Verification, notice = '申请已提交，等待管理员确认') {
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
  private currentVerification(msg: Incoming) {
    return this.store
      .continuityList<Verification>('verification')
      .find((v) => v.expires > Date.now() && routeKey(v.route) === routeKey(msg.route));
  }
  private enrollment(msg: Incoming, tree: Snapshot, status: boolean) {
    const invited = this.invitedNode(tree, msg);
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
        matches: [{ sid: invited.s.id, version: this.fingerprint(tree, invited, 'claim') }],
      });
    const v = this.currentVerification(msg);
    if (v?.state === 'pending') return this.waiting(v, '刚刚检查过，管理员还没有批准');
    if (v?.state === 'approved') return this.lookup(msg, v.query, v);
    if (status && v?.state === 'denied') return card('申请未获批准，没有接手任何任务。');
    if (this.links().some((l) => sameChat(l.route, msg.route))) {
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
  // The second private endpoint must be explicitly delegated and the requester
  // must share the request number out of band. No broadcast of approval prompts.
  private review(tree: Snapshot, msg: Incoming, id: string, command: string) {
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
      const a = this.store.continuityGet<Ticket>('review', token);
      const n = a && tree.nodes.get(a.sid);
      if (
        !a ||
        !n ||
        a.actor !== routeKey(msg.route) ||
        a.data !== id ||
        a.expires <= Date.now() ||
        n.s.workspace !== workspace ||
        a.op !== l.personal.version ||
        a.fingerprint !== this.fingerprint(tree, n, 'claim')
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
      this.store.continuitySave('review', token, {
        sid: n.s.id,
        actor: routeKey(msg.route),
        data: id,
        expires: Date.now() + 300000,
        op: l.personal!.version,
        fingerprint: this.fingerprint(tree, n, 'claim'),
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

  private offer(msg: Incoming, key: string) {
    const a = this.store.continuityGet<Offer>('offer', key);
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
    const tree = this.tree(),
      rows = this.candidates(tree, msg, this.visible(tree, msg));
    const search = this.searchable(rows);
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
        return { sid, version: this.fingerprint(tree, n, 'claim') };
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
    const tree = this.tree(),
      rows = this.candidates(tree, msg, this.visible(tree, msg));
    // Pending confirmations must never send a bare “确认” or “1” to the
    // previous focus or to the bot's original conversation.
    const actor = hash(routeKey(msg.route));
    const choice: Choice = { expires: Date.now() + lifetime, id };
    const f = this.focus(msg);
    // Reading a directory does not change the destination of an existing conversation.
    if (f && !f.guard && (!a.flow || (a.flow === 'find' && wantsTakeover(a.query))))
      this.store.continuitySave('focus', actor, { ...f, guard: true });
    const indexed = new Map(rows.map((n) => [n.s.id, n]));
    const candidates = a.matches.filter((m) => !a.roots || !indexed.get(m.sid)?.parent);
    const options = candidates.slice(a.page * 3, a.page * 3 + 3);
    const cancel = button('取消', 'dismiss ' + id);
    const linked = this.links().some((l) => sameChat(l.route, msg.route));
    const request = button(linked ? '申请接续' : '申请关联', 'request ' + id);
    const today = button('扩大到今天', 'today ' + id);
    this.store.continuitySave('choosing', actor, choice);
    this.store.continuitySave('offer', id, a);
    if (!candidates.length) {
      const invite = rows.find((n) => n.invitation);
      if (invite)
        return card(
          '没有匹配到可接手的任务。你还有一份工作台邀请，可先核对邀请中的任务。',
          button('查看邀请', 'link'),
          ...(a.recent ? [today] : []),
          cancel,
        );
      const pending = this.currentVerification(msg);
      if (pending?.state === 'pending') return this.waiting(pending, '已有一项申请等待管理员确认');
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
      if (!n || !match || this.fingerprint(tree, n, 'claim') !== match.version)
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
        this.store.continuitySave('offer', id, a);
        return this.take(msg, id);
      }
      const children = rows.filter((k) => k.parent === n.s.id);
      const done = children.filter((k) => k.t?.state === 'completed').length;
      const scope = g
        ? ['查看', ...g.rights.map((r) => names[r])].join('、') +
          (g.scope !== 'node' ? ' · 已授权分支' + (g.future ? '及未来下级' : '') : ' · 仅此节点') +
          (g.notify ? ' · 有通知' : ' · 不推送')
        : n.owner
          ? '仅此任务 · 查看和补充 · 不主动推送'
          : '保留原聊天权限和投递方式';
      const enroll = !!n.invitation;
      a.continuous = !a.draft && (!g || g.rights.includes('send'));
      this.store.continuitySave('offer', id, a);
      const text = [
        enroll ? '工作台邀请 · ' + title(n) : path(rows, n),
        this.description(n),
        (n.s.agent === 'codex' ? 'Codex' : n.s.agent) + ' · ' + this.status(n),
        ...(!enroll && children.length
          ? ['可见子任务 ' + children.length + ' 个，已完成 ' + done + ' 个']
          : []),
        ...(enroll
          ? [
              '确认后，此飞书私聊仅可查看和补充这一项任务。',
              '不开放其他或今后新建的任务，不主动推送。',
            ]
          : [scope]),
        a.continuous
          ? '点击后直接发文字继续，15 分钟无输入后退出。确认不会启动执行。'
          : '确认不会启动执行。',
        ...(a.draft ? ['待发送草稿 · ' + a.draft.slice(0, 200)] : []),
      ].join('\n');
      const label = enroll
        ? a.continuous
          ? '确认关联并继续'
          : '确认关联，核对草稿'
        : a.continuous
          ? '继续对话'
          : '确认接手';
      return card(
        text,
        { ...button(label, 'take ' + id), group: 'urgent' },
        ...(!enroll && children.length ? [button('查看子任务', 'children ' + id)] : []),
        ...(enroll ? [] : [button('换一个', 'choose ' + id)]),
        cancel,
      );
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
      if (!n || this.fingerprint(tree, n, 'claim') !== match.version) {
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
            : this.status(n);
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
            this.description(n) +
            (duplicate ? ' · ' + this.short(rows, n) : ''),
        );
      } else lines.push(label + ' · ' + this.description(n) + ' · ' + n.s.id.slice(0, 8));
      actions.push(
        button((a.flow ? number : n.s.id.slice(0, 8)) + ' · ' + title(n), 'pick ' + id + ' ' + pos),
      );
    }
    if (a.flow) {
      choice.positions = positions;
      choice.previous = a.page > 0;
      choice.more = (a.page + 1) * 3 < candidates.length;
      this.store.continuitySave('choosing', actor, choice);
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
  private description(n: Node) {
    return (
      (n.s.route.platform === 'local' ? '工作台' : '原聊天') +
      ' · ' +
      new Date(n.t?.createdAt ?? n.s.createdAt).toLocaleString('zh-CN', { hour12: false }) +
      ' 创建 · ' +
      (n.parent ? '子任务' : '主任务')
    );
  }
  private take(msg: Incoming, id: string) {
    return this.store.atomic(() => {
      const a = this.offer(msg, id),
        tree = this.tree();
      if (!a.selected) throw Error('请先选择一个候选。');
      const first = !a.receipt;
      if (!a.receipt) {
        const n = this.candidates(tree, msg, this.visible(tree, msg)).find(
          (k) => k.s.id === a.selected,
        );
        const match = a.matches.find((m) => m.sid === a.selected);
        if (!n || !match || match.version !== this.fingerprint(tree, n, 'claim'))
          throw Error('任务或权限已更新，请重新查找。');
        let g = n.grant;
        if (n.invitation) g = this.redeem(n, msg);
        else if (n.owner) g = this.grantNode(n, n.owner, false);
        if (g && !g.active) {
          g = {
            ...g,
            active: g.anchor === n.s.id,
            activeRoots: [...(g.activeRoots ?? []), n.s.id],
            version: g.version + 1,
            since: g.requested ? Date.now() : g.since,
          };
          this.store.continuitySave('grant', g.id, g);
        }
        a.receipt = { sid: n.s.id, grant: g?.id };
        this.store.continuitySave('offer', id, a);
        this.record(n.s.id, msg.route.platform, '已接手原会话，未启动执行');
        const f = this.focus(msg);
        if (f && f.sid !== n.s.id) this.leave(msg);
      }
      const rows = this.visible(tree, msg),
        n = this.find(rows, a.receipt.sid);
      if (n.grant?.id !== a.receipt.grant || (n.grant && !n.grant.active))
        throw Error('授权已变更。');
      if (first && a.continuous) this.startFocus(msg, n);
      const f = this.focus(msg);
      const active = f?.sid === n.s.id && f.expires > Date.now() && f.grant === n.grant?.id;
      if (a.continuous && active) {
        const key = this.short(rows, n);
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
          this.permits(n, 'send')
            ? [button('在新话题继续', 'topic ' + n.s.id)]
            : []),
          ...(msg.route.platform === 'lark' &&
          !msg.route.thread &&
          this.candidates(tree, msg, rows).some((k) => k.parent === n.s.id && !k.invitation)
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
      if (a.draft && this.permits(n, 'send')) {
        result.text += '\n草稿尚未发送 · ' + a.draft;
        // Keep a single submission token on repeated confirmations.
        if (!a.compose) {
          a.compose =
            this.form(tree, msg, 'send', '发送给「' + title(n) + '」', n, a.draft)[0] ??
            this.action(tree, msg, n, '发送草稿给「' + title(n) + '」', 'draft', a.draft);
          this.store.continuitySave('offer', id, a);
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
    const candidates = this.candidates(tree, msg, rows).filter(
      (k) => under(tree, k, n.s.id) && k.s.id !== n.s.id,
    );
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
      this.store.continuitySave('grant', g.id, grant);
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
      this.action(tree, msg, n, '确认接手分支', 'branch', JSON.stringify([future, digest])),
      button(
        future ? '仅已有节点' : '包含未来下级和拆分',
        'branch ' + n.s.id + (future ? '' : ' future'),
      ),
      button('取消', 'open ' + n.s.id),
    );
  }
  private choice(msg: Incoming) {
    return this.store.continuityGet<Choice>('choosing', hash(routeKey(msg.route)));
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
    const offer = this.store.continuityGet<Offer>('offer', choice.id);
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
      const tree = this.tree();
      const visible = this.candidates(tree, msg, this.visible(tree, msg));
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
    this.store.continuitySave('choosing', hash(routeKey(msg.route)), {
      expires: 0,
      closedUntil: Date.now() + 30_000,
    } satisfies Choice);
  }
  private focus(msg: Incoming) {
    return this.store.continuityGet<Focus>('focus', hash(routeKey(msg.route)));
  }
  private leave(msg: Incoming) {
    this.store.continuitySave('choosing', hash(routeKey(msg.route)), undefined);
    const f = this.focus(msg);
    if (f)
      this.store.continuitySave('focus', hash(routeKey(msg.route)), {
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
        const tree = this.tree();
        if (
          this.candidates(tree, msg, this.visible(tree, msg)).some(
            (n) => normalize(n.title) === normalize(target),
          )
        )
          return 'find ' + text;
      }
    }
    if (op && !msg.attachments?.length) return op;
    if (!privateInput(msg)) return;
    const current = this.focus(msg);
    const simple = msg.text.trim().replace(/[。！？?!]+$/u, '');
    if (!msg.attachments?.length && /^(继续|好|好的|确认|[1-9]\d*)$/.test(simple)) {
      const choice = this.store.continuityGet<{ expires: number }>(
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
    this.require(n, 'send');
    this.store.continuitySave('choosing', hash(routeKey(msg.route)), undefined);
    this.store.continuitySave('focus', hash(routeKey(msg.route)), {
      sid: n.s.id,
      grant: n.grant?.id,
      expires: Date.now() + 900000,
      stage: n.s.currentStageId,
      guard,
      revision: this.focusRevision(n),
    } satisfies Focus);
  }
  private focusRevision(n: Node) {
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
  private say(msg: Incoming, tree: Snapshot, rows: Node[], text: string) {
    const f = this.focus(msg),
      n = rows.find((k) => k.s.id === f?.sid);
    const input = n && this.permits(n, 'send') ? this.focusState(n, f) : 'resume';
    if (!n || input === 'resume') {
      this.store.continuitySave('focus', hash(routeKey(msg.route)), undefined);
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
    this.require(n, 'send');
    return card(
      '目标或任务状态有变化，本条尚未提交。请核对「' +
        title(n) +
        '」 · ' +
        n.s.agent +
        ' · ' +
        this.status(n) +
        '\n' +
        text.slice(0, 320),
      this.action(tree, msg, n, '发送给「' + title(n) + '」', 'draft', text),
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
      const focus = this.focus(msg);
      const task = rows.find(
        (n) =>
          n.s.id === focus?.sid &&
          focus.expires > Date.now() &&
          n.grant?.id === focus.grant &&
          this.permits(n, 'send'),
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
      const f = this.focus(msg);
      if (op === 'resume-last') {
        const last = rows.find(
          (n) => n.s.id === f?.sid && n.grant?.id === f.grant && this.permits(n, 'send'),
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
            matches: [{ sid: last.s.id, version: this.fingerprint(tree, last, 'claim') }],
          },
          true,
        );
      }
      const parent = key
        ? this.find(rows, key)
        : rows.find((n) => n.s.id === f?.sid && f.expires > Date.now());
      if (!parent || !this.permits(parent, 'send'))
        return card('请先发“接管 任务名”进入父任务。', button('我的任务', 'browse list'));
      const children = this.candidates(tree, msg, rows).filter(
        (n) => n.parent === parent.s.id && !n.invitation,
      );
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
          version: this.fingerprint(tree, n, 'claim'),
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
    if (op === 'verify') return this.review(tree, msg, key, text);
    if (op === 'exit') return this.leave(msg);
    if (op === 'say') return this.say(msg, tree, rows, body.slice(3).trim());
    if (op === 'file')
      return card('连续对话目前只接受文字，请退出后在原会话上传。', button('退出连续对话', 'exit'));
    if (op === 'unlink') {
      const link = this.links().find((l) => sameChat(l.route, msg.route));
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
      if (op === 'check' && this.invitedNode(tree, msg)) return this.enrollment(msg, tree, true);
      const v = this.verification(key);
      if (routeKey(v.route) !== routeKey(msg.route)) throw Error('请求不可用。');
      if (op === 'withdraw' && v.state === 'pending') {
        this.store.continuitySave('verification', key, undefined);
        return card('申请已取消。');
      }
      if (v.state === 'approved') return this.lookup(msg, v.query, v);
      if (v.state === 'denied') return card('验证未获通过，本次未接手。');
      return this.waiting(v, '刚刚检查过，管理员还没有批准');
    }
    if (['focus', 'branch', 'remove', 'notify', 'once'].includes(op)) {
      const n = this.find(rows, key);
      this.require(n, 'send');
      const g = n.grant;
      if (op === 'focus') {
        const prev = this.focus(msg);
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
          this.action(tree, msg, n, '确认移除', 'remove'),
          button('取消', 'open ' + key),
        );
      if (op === 'notify' && (g.personal || g.requested))
        return card(
          '通知范围 · ' +
            title(tree.nodes.get(g.anchor)!) +
            (g.scope === 'branch' ? '及已授权下级' : ''),
          this.action(tree, msg, n, g.notify ? '关闭主动通知' : '推送待办和进展', 'notify'),
          ...(!g.notify ? [button('补充并仅通知本次', 'once ' + key)] : []),
          button('返回任务', 'open ' + key),
        );
      if (op === 'once' && (g.personal || g.requested) && !g.notify) {
        if (!text)
          return card(
            '仅本次执行返回结果后提醒。也可发送 /tab work once ' + key + ' 要求',
            ...this.form(tree, msg, 'once', '发送给「' + title(n) + '」并提醒', n),
          );
        return this.submit(tree, rows, msg, n, text, false, true);
      }
      throw Error('此入口由工作台管理。');
    }
    const a = this.offer(msg, key);
    if (a.receipt) throw Error('该请求已经处理。');
    if (op === 'dismiss') {
      this.store.continuitySave('offer', key, undefined);
      if (this.choice(msg)?.id === key) this.closeChoice(msg);
      return card('已取消，未启动执行。');
    }
    if (op === 'request') {
      this.store.continuitySave('offer', key, undefined);
      return this.request(msg, a.query);
    }
    if (op === 'today')
      return this.lookup(msg, a.query.replace(/刚才|刚刚/g, '今天'), undefined, a.flow);
    if (op === 'children' || op === 'back') {
      const visible = this.candidates(tree, msg, rows);
      const sid = op === 'children' ? a.selected : a.fromParent;
      const parent = visible.find((k) => k.s.id === sid);
      if (!parent || parent.invitation) throw Error('请重新打开任务。');
      const children = visible.filter((k) => k.parent === sid && !k.invitation);
      if (op === 'children' && !children.length) throw Error('暂无可查看的子任务，请重新打开。');
      const items = op === 'children' ? children : [parent];
      this.store.continuitySave('offer', key, undefined);
      return this.present(msg, code(), {
        ...a,
        draft: '',
        selected: op === 'children' ? undefined : sid,
        fromParent: op === 'children' ? sid : undefined,
        page: 0,
        roots: false,
        recent: false,
        matches: items.map((k) => ({ sid: k.s.id, version: this.fingerprint(tree, k, 'claim') })),
      });
    }
    if (op === 'choose' && a.matches.length === 1 && !a.fromParent) {
      this.store.continuitySave('offer', key, undefined);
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
    this.store.continuitySave('offer', key, undefined);
    const view = this.present(msg, code(), a, op === 'pick');
    // A second tap or an immediately repeated "第二个" is not a work instruction.
    if (a.flow && op === 'pick' && !this.choice(msg)) this.closeChoice(msg);
    return view;
  }

  async handle(msg: Incoming): Promise<Card> {
    this.prune();
    if (!this.allowed(msg.route) || this.stopped) throw Error('入口已失效。');
    if (msg.quoted || msg.unresolvedQuote || msg.attachments?.length)
      throw Error('请在原聊天中单独发送管理命令。');
    const body = msg.text.trim().replace(/^\/tab\s+work(?:\s+|$)/, '');
    const [op = '', key = '', ...extras] = body.split(/\s+/);
    const text = body.replace(/^\S+\s+\S+\s*/, '').trim();
    if (op === 'pair') {
      const c = this.challenge(key);
      if (
        c.proof ||
        c.account !== msg.route.account ||
        msg.groupMessage ||
        msg.direct !== true ||
        msg.route.platform === 'local'
      )
        throw Error('请在指定机器人私聊中发送一次有效的配对命令。');
      this.store.continuitySave('challenge', key, { ...c, proof: { ...msg.route, thread: '' } });
      return card('身份已验证，请返回工作台核对账号并确认关联。不会自动公开任何任务。');
    }
    const tree = this.tree(),
      rows = this.visible(tree, msg);
    const result = this.handleChatCommand(op, key, text, body, msg, tree, rows);
    if (result) return result;
    if (op === 'new')
      return card(
        '创建独立主任务，使用本聊天默认工作区，提交后立即运行。也可以发送 /tab task 任务目标。',
        ...this.form(tree, msg, 'new', '创建并执行'),
        button('返回目录', ''),
      );
    if (op === 'compose') {
      const form = this.store.continuityGet<Ticket>('form', key);
      if (
        !form ||
        form.expires <= Date.now() ||
        form.actor !== routeKey(msg.route) ||
        !text ||
        text.length > 2000
      )
        throw Error('请重新打开任务表单。');
      this.store.continuitySave('form', key, undefined);
      if (form.op === 'new') {
        await this.newRoot(msg, text);
        return card('主任务已建立。', button('我的任务', ''));
      }
      const target = this.find(rows, form.sid);
      if (this.fingerprint(tree, target, form.op) !== form.fingerprint) {
        if (form.op === 'send' || form.op === 'once') return this.recheck(tree, msg, target, text);
        throw Error('任务已更新，请重新打开表单。');
      }
      return this.handle({ ...msg, text: '/tab work ' + form.op + ' ' + form.sid + ' ' + text });
    }
    if (['', 'list', 'pending', 'search'].includes(op))
      return this.directory(rows, op, [key, ...extras], msg);
    if (op === 'confirm') return this.execute(key, tree, rows, msg);
    const n = this.find(rows, key),
      id = this.short(rows, n);
    if (op === 'open') return this.show(rows, n, tree, msg, Number(extras[0] ?? 1));
    if (n.grant && !n.grant.active) throw Error('请先打开任务确认接手。');
    if (op === 'send') {
      this.require(n, 'send');
      if (!text)
        return card(
          '向「' +
            title(n) +
            '」补充要求\n/tab work send ' +
            id +
            ' 具体要求\n主聊天不会自动切换。',
          ...this.form(tree, msg, 'send', '发送给「' + title(n) + '」', n),
          button('返回任务', 'open ' + id),
        );
      return this.submit(tree, rows, msg, n, text);
    }
    if (op === 'child') {
      this.require(n, 'child');
      if (n.grant && !n.grant.future) throw Error('入口未包含未来下级。');
      if (!text)
        return card(
          '直接父任务 · ' +
            path(rows, n) +
            '\n/tab work child ' +
            id +
            ' 目标\n也可填写 目标 | 验收条件 | Agent | 依赖节点码，多项以英文逗号分隔。',
          ...this.form(tree, msg, 'child', '预览子任务', n),
          button('返回任务', 'open ' + id),
        );
      const [goal, criteria, agent, deps] = text.split('|').map((v) => v.trim());
      if (!goal || goal.length > 8000) throw Error('请填写有效目标。');
      const dependencies = deps
        ? deps.split(',').map((k) => {
            const dep = this.find(rows, k.trim());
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
      const impact = this.impact(tree, n, rows);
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
        this.action(tree, msg, n, '确认创建', 'child', JSON.stringify(input)),
        button('返回任务', 'open ' + id),
      );
    }
    if (op === 'requests') return this.requests(tree, n, msg, id);
    if (op === 'answer') {
      this.require(n, 'approve');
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
      const answers = z
        .record(z.string(), z.array(z.string()))
        .parse(JSON.parse(text.slice(request.length).trim()));
      this.m.answer(n.s.id, request, { answers });
      this.record(n.s.id, msg.route.platform, '已回答问题');
      return card('已提交回答。');
    }
    if (op === 'control') {
      this.require(n, 'control');
      const affected = this.impact(tree, n, rows, true);
      return card(
        '影响分支 · ' +
          affected.length +
          ' 个节点\n' +
          affected.map(title).join(' / ') +
          '\n取消不可恢复，操作前请核对范围。',
        this.action(tree, msg, n, '确认暂停', 'pause'),
        this.action(tree, msg, n, '确认恢复', 'resume'),
        this.action(tree, msg, n, '确认取消整条分支', 'cancel'),
      );
    }
    if (['settings', 'models', 'model', 'relay'].includes(op))
      return this.settings(tree, n, msg, id, op, text);
    throw Error('请用 /tab work 重新选择。');
  }
}
