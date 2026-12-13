import { randomBytes, randomUUID } from 'node:crypto';
import type { Store } from './store.js';
import {
  routeKey,
  type Channel,
  type Incoming,
  type ManagementButton,
  type Route,
} from './types.js';

export type GroupTarget = {
  sid: string;
  title: string;
  version: string;
  path: string;
  created: number;
  status: string;
  clear?: boolean;
};
type Card = { text: string; buttons: ManagementButton[] };
export type Access = 'owner' | 'selected' | 'all';
type Member = { id: string; name: string };
export type GroupContext = {
  store: Store;
  channel: (account: string) => Channel | undefined;
  allowed: (route: Route) => boolean;
  owner: (group: Route) => Route | undefined;
  identity?: (dm: Route) => string | undefined;
  targets: (dm: Route, query: string) => Promise<GroupTarget[]>;
  bind: (
    dm: Route,
    group: Route,
    target: GroupTarget,
    access: Access,
    members: string[],
    name: string,
  ) => Promise<void | Card>;
  deliver: (msg: Incoming, view: Card) => Promise<void>;
};

type Pending = {
  id: string;
  code: string;
  expires: number;
  group: Route;
  dm: Route;
  identity?: string;
  name: string;
  query: string;
  targets: GroupTarget[];
  choice?: number;
  page: number;
  scope?: 'all' | 'selected';
  members: Member[];
  selected: string[];
};

const kind = 'group-review';
const ttl = 5 * 60_000;
const prefix = '/tab work group-review ';
const size = 4;
const token = () => randomBytes(12).toString('hex');
const card = (text: string, ...buttons: ManagementButton[]): Card => ({ text, buttons });
const compact = (s: string, n = 48) =>
  s
    .replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, n);
const invalid = () =>
  card(
    '这份申请已失效、已处理或不属于当前私聊。发送“查看群接管申请”查看待处理项，或回群重新 @机器人 申请。',
  );
const entries: ManagementButton = { label: '我的接管入口', command: '/tab work bound list' };
const destination = (p: Pending) => {
  const thread = p.group.thread;
  const place = thread === '@new' ? '在群中新建话题' : thread ? '群内已有话题' : '群聊主窗口';
  return (p.name ? '「' + p.name + '」' : '未取得群名') + '\n' + place + ' · 核对码 ' + p.code;
};

const targetLabel = (t: GroupTarget) => {
  const detail = [
    compact(t.path, 80),
    compact(t.status, 18),
    new Date(t.created).toLocaleString('zh-CN'),
  ]
    .filter(Boolean)
    .join(' · ');
  return '「' + compact(t.title, 64) + '」\n' + detail;
};
function button(p: Pending, label: string, action: string): ManagementButton {
  return { label: label.slice(0, 32), command: prefix + p.id + ' ' + action };
}
function pages(p: Pending, count: number) {
  const b: ManagementButton[] = [];
  if (p.page) b.push(button(p, '上一页', 'prev'));
  if ((p.page + 1) * size < count) b.push(button(p, '下一页', 'next'));
  return b;
}

function render(p: Pending): Card {
  const heading = '群接管申请 · 请与群里核对\n' + destination(p);
  const cancel = button(p, '取消申请', 'cancel');
  if (!p.targets.length)
    return card(
      heading +
        '\n未找到可接管的任务。请在这个私聊中发送“我的任务”核对授权和任务名称，再回群 @机器人 接管。',
    );
  const t = p.choice === undefined ? undefined : p.targets[p.choice];
  if (!t) {
    const start = p.page * size;
    const slice = p.targets.slice(start, start + size);
    return card(
      heading +
        '\n请选择要接管的任务，下一步确认权限。\n' +
        slice.map((v, i) => start + i + 1 + '. ' + targetLabel(v)).join('\n'),
      ...slice.map((v, i) =>
        button(p, start + i + 1 + '. ' + compact(v.title, 24), 'pick ' + (start + i)),
      ),
      ...pages(p, p.targets.length),
      cancel,
    );
  }
  const info =
    heading +
    '\n' +
    targetLabel(t) +
    '\n即使仅本人可操作，群成员也能看到群中指令、任务标题和回复。\n仅可查看进展和补充这一个任务，受 Bot 允许名单限制。不会开放其他任务或管理权限。\n请在申请后 5 分钟内确认。确认后持续有效，直至解除或原授权失效。';
  const shared =
    info +
    '\n获准成员的要求会交给原任务的 Agent。它可以使用原会话的上下文和工具，请只向可信成员开放。';
  const back = button(p, '返回选择权限', 'back');
  if (p.scope === 'all')
    return card(
      shared + '\n确认让全部获准的群成员操作吗？以后加入且符合允许名单的成员也可操作。',
      button(p, '确认全体成员', 'confirm'),
      back,
      cancel,
    );
  if (p.scope === 'selected') {
    const memberLabel = (m: Member) => {
      const name = compact(m.name, 16);
      const duplicate = p.members.some(
        (other) => other.id !== m.id && compact(other.name, 16) === name,
      );
      return duplicate ? name + ' · ' + compact(m.id.slice(-6)) : name;
    };
    const picked = p.members.filter((m) => p.selected.includes(m.id));
    const start = p.page * size;
    const list = p.members.slice(start, start + size);
    const summary = picked.length
      ? '已选 ' + picked.map(memberLabel).join('、')
      : '你始终可以操作。请勾选其他成员，再次点按可取消。';
    return card(
      shared +
        '\n' +
        (list.length ? summary : '没有可选成员。请检查群成员读取权限与 Bot 允许名单。'),
      ...list.map((m, i) =>
        button(
          p,
          (p.selected.includes(m.id) ? '✓ ' : '') + memberLabel(m),
          'toggle ' + (start + i),
        ),
      ),
      ...pages(p, p.members.length),
      ...(picked.length ? [button(p, '确认指定成员（' + picked.length + '）', 'confirm')] : []),
      back,
      cancel,
    );
  }
  return card(
    info + '\n请选择操作范围。点“仅本人可操作”即确认接管。',
    button(p, '仅本人可操作', 'owner'),
    button(p, '指定成员', 'selected'),
    button(p, '全体成员', 'all'),
    ...(p.targets.length > 1 ? [button(p, '重新选择任务', 'reset')] : []),
    cancel,
  );
}

export class LarkGroupTakeover {
  constructor(private ctx: GroupContext) {}

  // A group name, a thread root or the public check code never proves ownership.
  private owner(group: Route) {
    if (
      group.platform !== 'lark' ||
      !group.conversation ||
      !group.sender ||
      !this.ctx.allowed(group)
    )
      return;
    const dm = this.ctx.owner(group);
    if (
      dm?.platform === 'lark' &&
      dm.account === group.account &&
      dm.sender === group.sender &&
      dm.conversation &&
      dm.conversation !== group.conversation &&
      !dm.thread &&
      this.ctx.allowed(dm)
    )
      return dm;
  }
  private valid(p: Pending, dm: Route) {
    const current = this.owner(p.group);
    return (
      p.expires > Date.now() &&
      current &&
      routeKey(p.dm) === routeKey(dm) &&
      routeKey(current) === routeKey(dm) &&
      (!this.ctx.identity || (!!p.identity && this.ctx.identity(dm) === p.identity))
    );
  }
  private active() {
    this.ctx.store.continuityPrune(kind, Date.now() - ttl);
    return this.ctx.store.continuityList<Pending>(kind);
  }
  hasPending(group: Route): boolean {
    const key = routeKey(group);
    return this.ctx.store
      .continuityList<Pending>(kind)
      .some((p) => routeKey(p.group) === key && !!this.valid(p, p.dm));
  }
  private async chat(group: Route) {
    try {
      return await this.ctx.channel(group.account)?.larkChat?.(group.conversation);
    } catch {
      return undefined;
    }
  }
  private async roster(group: Route) {
    const members = (await this.chat(group))?.members ?? [];
    return members.filter(
      (m) =>
        m.id && m.name && m.id !== group.sender && this.ctx.allowed({ ...group, sender: m.id }),
    );
  }
  async request(msg: Incoming, query: string): Promise<Card> {
    if (
      msg.direct ||
      !msg.groupMessage?.mentioned ||
      msg.attachments?.length ||
      msg.unresolvedQuote
    )
      return card('请在目标群或话题中 @机器人，单独发送“接管 任务名称”。');
    const group = msg.route;
    const dm = this.owner(group);
    if (!dm) return card('请先在此机器人的本人私聊中发送“关联工作台”，完成身份关联后再回群申请。');
    const p: Pending = {
      id: token(),
      code: randomBytes(3).toString('hex').toUpperCase(),
      expires: Date.now() + ttl,
      group,
      dm,
      identity: this.ctx.identity?.(dm),
      name: '',
      query,
      targets: [],
      page: 0,
      members: [],
      selected: [],
    };
    // Supersede requests for exactly this sender, bot and destination. Reserve
    // the slot before asynchronous lookups so a slower older request cannot win.
    this.ctx.store.atomic(() => {
      for (const prior of this.active())
        if (routeKey(prior.group) === routeKey(group))
          this.ctx.store.continuitySave(kind, prior.id, undefined);
      this.ctx.store.continuitySave(kind, p.id, p);
    });
    const hint =
      '群接管核对码 ' +
      p.code +
      ' · 5 分钟内有效。\n请在此机器人的本人私聊中核对。若没收到卡片，请发送“查看群接管申请”。';
    try {
      const [chat, targets] = await Promise.all([this.chat(group), this.ctx.targets(dm, query)]);
      p.name = compact(chat?.name ?? '');
      p.targets = targets;
      if (targets.length === 1) p.choice = 0;
      if (!this.valid(p, dm) || !this.ctx.store.continuityGet(kind, p.id))
        return card('本次申请已失效，请检查私聊中的最新申请。');
      this.ctx.store.continuitySave(kind, p.id, p);
      // Never forward the public message ID, reply anchor or management context.
      await this.ctx.deliver({ route: dm, direct: true, id: randomUUID(), text: '' }, render(p));
      if (!targets.length) this.advance(p, false);
    } catch {
      // Even the existence and number of matches must stay private. Persisted
      // requests remain recoverable if card delivery fails.
    }
    return card(hint);
  }

  // Rotate the private token on every change. Consume it in the same transaction
  // as the freshness check, before any asynchronous bind or topic creation.
  private advance(p: Pending, keep: boolean) {
    return this.ctx.store.atomic(() => {
      if (!this.valid(p, p.dm) || !this.ctx.store.continuityGet(kind, p.id)) return false;
      this.ctx.store.continuitySave(kind, p.id, undefined);
      if (keep) {
        p.id = token();
        this.ctx.store.continuitySave(kind, p.id, p);
      }
      return true;
    });
  }
  async review(msg: Incoming, args: string): Promise<Card> {
    const dm = msg.route;
    if (
      dm.platform !== 'lark' ||
      !msg.direct ||
      msg.groupMessage ||
      dm.thread ||
      msg.quoted ||
      msg.unresolvedQuote ||
      msg.attachments?.length ||
      !this.ctx.allowed(dm)
    )
      return invalid();
    const [id, action, index] = args.trim().split(/\s+/);
    let p: Pending | undefined;
    if (!id) {
      const list = this.active().filter(
        (v) => routeKey(v.dm) === routeKey(dm) && this.valid(v, dm),
      );
      if (!list.length)
        return card('没有待确认的群接管申请。请在目标群或话题中 @机器人 发送“接管 任务名称”。');
      if (list.length > 1)
        return card(
          '请选择群里的核对码，只显示最近的申请。',
          ...list
            .slice(0, 8)
            .map((v) => button(v, v.code + ' · ' + (v.name || '未取得群名'), 'show')),
        );
      p = list[0];
    } else p = this.ctx.store.continuityGet<Pending>(kind, id);
    if (!p || !this.valid(p, dm)) return invalid();
    if (
      id &&
      args !== p.id + ' show' &&
      !render(p).buttons.some((b) => b.command === prefix + args)
    )
      return invalid();
    if (action === 'cancel')
      return this.advance(p, false) ? card('已取消这次群接管申请，未开放任务。') : invalid();
    let current: GroupTarget[];
    try {
      current = await this.ctx.targets(dm, p.query);
    } catch {
      return card('暂时无法核对任务，请稍后重新发送“查看群接管申请”。');
    }
    // A lookup or the initial private delivery may have failed. A retry
    // without a prior result may only show candidates, never approve one.
    if (!p.targets.length) {
      p.targets = current;
      if (current.length === 1) p.choice = 0;
      return this.advance(p, !!current.length) ? render(p) : invalid();
    }
    const target = p.choice === undefined ? undefined : p.targets[p.choice];
    const check = target && action !== 'reset' ? [target] : p.targets;
    if (check.some((t) => !current.some((v) => v.sid === t.sid && v.version === t.version))) {
      this.advance(p, false);
      return card('任务或授权已变化，未接管。请回群重新 @机器人 申请。');
    }
    if (action === 'owner' || action === 'confirm') {
      const access = p.scope ?? 'owner';
      if (!target) return invalid();
      if (access === 'selected') {
        const members = new Map((await this.roster(p.group)).map((m) => [m.id, m.name]));
        const original = new Map(p.members.map((m) => [m.id, m.name]));
        if (
          !p.selected.length ||
          p.selected.some((uid) => !members.has(uid) || members.get(uid) !== original.get(uid))
        ) {
          this.advance(p, false);
          return card('无法核对所选成员或允许名单已变化，未接管。请回群重新申请。');
        }
      }
      if (!this.advance(p, false)) return invalid();
      try {
        const result = await this.ctx.bind(
          dm,
          p.group,
          target,
          access,
          access === 'selected' ? p.selected : [],
          p.name,
        );
        return (
          result ??
          card(
            '已接管「' +
              compact(target.title) +
              '」。\n' +
              destination(p) +
              '\n未启动执行。在对应群或话题中 @机器人 发送“查看进展”可查看绑定后的最新回复，也可直接补充要求。',
            entries,
          )
        );
      } catch {
        return card(
          '接管未能确认。请先查看已有入口，确认目标位置没有绑定其他任务，再回群重新申请。',
          entries,
        );
      }
    }
    if (action === 'pick') p.choice = Number(index);
    if (action === 'reset') p.choice = undefined;
    if (action === 'all' || action === 'selected') {
      p.scope = action;
      if (action === 'selected') p.members = await this.roster(p.group);
    }
    if (action === 'back') {
      p.scope = undefined;
      p.members = [];
      p.selected = [];
    }
    if (action === 'toggle') {
      const uid = p.members[Number(index)]!.id;
      p.selected = p.selected.includes(uid)
        ? p.selected.filter((v) => v !== uid)
        : [...p.selected, uid];
    }
    if (action === 'next') p.page++;
    if (action === 'prev') p.page--;
    if (action === 'pick' || action === 'reset' || action === 'back') p.page = 0;
    return this.advance(p, true) ? render(p) : invalid();
  }
}
