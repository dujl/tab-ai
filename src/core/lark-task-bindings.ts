import { createHash, randomUUID, randomBytes } from 'node:crypto';
import {
  LarkGroupTakeover,
  type GroupTarget,
  type GroupContext,
  type Access,
} from './lark-group-takeover.js';
import { routeKey, type Incoming, type Route, type ManagementButton } from './types.js';
import { clues, intent, normalize, ordinal } from './mobile-takeover.js';
import { sameChat } from './virtual-sessions.js';

export type LarkBinding = {
  id: string;
  owner: Route;
  destination: Route;
  sid: string;
  grant: string;
  identity: string;
  group: boolean;
  access: Access;
  members: string[];
  name: string;
  since: number;
  afterEventId: number;
};
type Context = Omit<GroupContext, 'bind'> & {
  identity: (dm: Route) => string | undefined;
  validate: (dm: Route, target: GroupTarget) => void;
  activate: (dm: Route, target: GroupTarget) => string;
  describe: (b: LarkBinding) =>
    | {
        title: string;
        parent?: string;
        status: string;
        latest?: string;
        version: string;
        confirm: boolean;
      }
    | undefined;
  submit: (b: LarkBinding, msg: Incoming, confirmed: boolean) => string;
  current: (route: Route) => string | undefined;
  record: (sid: string, actor: string, summary: string) => void;
};
type Menu = {
  id: string;
  actor: string;
  expires: number;
  page: number;
  items: GroupTarget[];
  create: boolean;
};
type Card = { text: string; buttons: ManagementButton[] };
type Confirmation = {
  binding: string;
  actor: string;
  expires: number;
  version: string;
  text: string;
};
const code = () => randomBytes(8).toString('hex');
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const action = (label: string, args: string): ManagementButton => ({
  label: label.slice(0, 32),
  command: '/tab work ' + args,
});
const card = (text: string, ...buttons: ManagementButton[]): Card => ({ text, buttons });
const privateChat = (m: Incoming) => m.direct === true && !m.groupMessage;
const root = (r: Route) => ({ ...r, thread: '' });
// A group has one destination independent of the sender. Actor rights are checked
// separately on each input, callback and queued job.
const key = (route: Route) => hash([route.account, route.conversation, route.thread]);
const kind = 'lark-binding';
// The dashboard and private chat use the same description. Never return
// route IDs, roster IDs, grant proofs or callback tokens as display labels.
function destination(b: LarkBinding) {
  const label = b.group
    ? [b.name || '未命名群聊', b.destination.thread ? '群话题' : '群聊主窗口'].join(' · ')
    : '私聊话题';
  const scope = {
    owner: '仅本人',
    selected: '本人和指定的 ' + b.members.length + ' 人',
    all: '全体获准成员',
  }[b.access];
  return { label, scope, group: b.group, since: b.since };
}
function locationLabel(b: LarkBinding) {
  const { label, scope, since } = destination(b);
  return [label, b.group ? scope : '', new Date(since).toLocaleString('zh-CN') + ' 接管']
    .filter(Boolean)
    .join(' · ');
}
const duration = 5 * 60_000;
const phrase = (s: string) =>
  s
    .trim()
    .replace(/[。！!？?]+$/u, '')
    .trim();

function request(text: string) {
  const s = phrase(text).replace(/^(?:(?:请|麻烦|帮我|给我|我想|我要|把|将)\s*)+/, '');
  const create =
    s.match(
      /^(?:在|用|开|开个|开一个|创建|新建)?(?:一个)?新(?:的)?话题(?:中|里|内|下|来|，|,|继续)?\s*(?:帮我)?(?:接管|接手|接续|继续|绑定|打开)\s*(.*)$/u,
    ) ??
    s.match(
      /^(.+?)(?:转到|移到|放到|放在|在|用)新(?:的)?话题(?:中|里|内)?(?:继续|接管|接手|接续)?$/u,
    ) ??
    s.match(/^(?:接管|接手|接续)\s*(.+?)(?:到|至)新(?:的)?话题$/u);
  if (create)
    return { create: true, query: '接管 ' + create[1]!.replace(/^(?:接管|接手)\s*/, '').trim() };
  const current =
    s.match(
      /^(?:在|用)?(?:(?:这个|当前|本|此)(?:群组?|话题)(?:中|里|内)?\s*)?(?:接管|接手|接续|绑定任务)\s*(.*)$/u,
    ) ?? s.match(/^\/tab work takeover(?:\s+(.*))?$/);
  if (current) return { create: false, query: '接管 ' + (current[1] ?? '').trim() };
}
export class LarkTaskBindings {
  private groups: LarkGroupTakeover;
  private store;
  constructor(private ctx: Context) {
    this.store = ctx.store;
    this.groups = new LarkGroupTakeover({
      ...ctx,
      bind: async (dm, destination, target, access, members, name) => {
        const result = await this.bind(dm, destination, target, true, access, members, name);
        if ('unconfirmed' in result || result.buttons.some((b) => b.topicUrl)) return result;
      },
    });
  }
  private all() {
    return this.store.continuityList<LarkBinding>(kind);
  }
  private find(route: Route) {
    return this.store.continuityGet<LarkBinding>(kind, key(route));
  }
  private allowed(b: LarkBinding, sender: string) {
    if (
      !this.ctx.allowed({ ...b.destination, sender }) ||
      !this.ctx.allowed(b.owner) ||
      this.ctx.identity(b.owner) !== b.identity
    )
      return false;
    return (
      sender === b.owner.sender ||
      (b.group && (b.access === 'all' || (b.access === 'selected' && b.members.includes(sender))))
    );
  }
  authorized(id: string, sender: string, sid: string, grant: string) {
    const b = this.all().find((v) => v.id === id);
    return !!b && b.sid === sid && b.grant === grant && this.allowed(b, sender);
  }
  locations(dm: Route, sid: string, grant: string) {
    return this.all()
      .filter(
        (b) =>
          b.sid === sid && b.grant === grant && sameChat(dm, b.owner) && this.allowed(b, dm.sender),
      )
      .sort((a, b) => b.since - a.since)
      .map(destination);
  }
  private incoming(b: LarkBinding): Incoming {
    const route = b.destination;
    return {
      id: randomUUID(),
      text: '',
      route,
      direct: !b.group,
      ...(b.group ? { groupMessage: { mentioned: true } } : {}),
      ...(route.thread ? { replyTo: route.thread } : {}),
    };
  }
  private async link(b: LarkBinding, label = '进入话题'): Promise<ManagementButton[]> {
    if (!b.destination.thread) return [];
    const channel = this.ctx.channel(b.owner.account);
    const url = await channel?.larkTopicUrl?.(b.destination).catch(() => undefined);
    return url ? [{ ...action(label, 'bound list'), topicUrl: url }] : [];
  }
  private controls(b: LarkBinding) {
    return [
      action('查看进展', 'bound status ' + b.id),
      action(b.group ? '解除群接管' : '解除话题接管', 'bound remove ' + b.id),
    ];
  }
  private async bind(
    dm: Route,
    destination: Route,
    target: GroupTarget,
    group: boolean,
    access: Access,
    members: string[],
    name: string,
  ) {
    const identity = this.ctx.identity(dm);
    if (
      !identity ||
      dm.account !== destination.account ||
      dm.sender !== destination.sender ||
      dm.platform !== 'lark' ||
      destination.platform !== 'lark' ||
      dm.thread ||
      !this.ctx.allowed(dm) ||
      !this.ctx.allowed(destination) ||
      (group
        ? dm.conversation === destination.conversation
        : !sameChat(dm, destination) || !destination.thread)
    )
      throw Error('请在已关联的本人私聊中核对入口。');
    this.ctx.validate(dm, target);
    const creating = destination.thread === '@new';
    const existing = creating
      ? this.all().find(
          (b) =>
            b.identity === identity &&
            b.group === group &&
            sameChat(b.destination, destination) &&
            !!b.destination.thread &&
            b.sid === target.sid &&
            this.ctx.describe(b),
        )
      : this.find(destination);
    if (existing) {
      if (
        existing.sid !== target.sid ||
        existing.identity !== identity ||
        existing.group !== group ||
        !this.ctx.describe(existing)
      )
        throw Error('这个入口已有绑定。请由原绑定人先解除，或换一个话题。');
      if (group) throw Error('这个群已有对应入口。请在原入口继续，或先解除旧的绑定。');
      return card(
        '该任务已绑定话题「' + target.title + '」，请进入原话题继续。',
        ...(await this.link(existing)),
        action('我的接管入口', 'bound list'),
      );
    }
    let route = destination;
    if (creating) {
      const channel = this.ctx.channel(dm.account);
      if (!channel?.createTopic) throw Error('当前机器人不支持创建话题。');
      const lock = hash([identity, group, destination.conversation, target.sid]);
      const prior = this.store.continuityGet<{ expires: number }>('lark-creating', lock);
      if (prior && prior.expires > Date.now())
        throw Error('话题正在创建或投递结果尚未确认，请先检查聊天，避免重复创建。');
      this.store.continuitySave('lark-creating', lock, { expires: Date.now() + duration });
      const origin: Incoming = {
        id: randomUUID(),
        text: '',
        route: root(destination),
        direct: !group,
        ...(group ? { groupMessage: { mentioned: true } } : {}),
      };
      const topic = await channel.createTopic(origin, target.title);
      if (
        !sameChat(topic.route, destination) ||
        !topic.route.thread ||
        topic.route.thread === '@new'
      )
        throw Error('无法核对话题归属，未接管。');
      route = topic.route;
      this.store.continuitySave('lark-creating', lock, undefined);
    }
    const b = this.store.atomic(() => {
      if (this.find(route) || identity !== this.ctx.identity(dm))
        throw Error('入口已改变，请重新核对。');
      // A group binding covers the location, while native sessions are per sender.
      const conflicts = this.store
        .list()
        .some(
          (s) =>
            s.route.platform === 'lark' &&
            key(s.route) === key(route) &&
            this.store.current(s.route)?.id === s.id &&
            (s.taskId ||
              s.nativeId ||
              s.operation ||
              ['running', 'waiting', 'detached'].includes(s.status)),
        );
      if (conflicts) throw Error('此处已有任务或正在执行。请另开话题接管。');
      if (members.some((sender) => !this.ctx.allowed({ ...route, sender })))
        throw Error('允许名单已更新，未接管。');
      const grant = this.ctx.activate(dm, target);
      const binding: LarkBinding = {
        id: code(),
        owner: dm,
        destination: route,
        sid: target.sid,
        grant,
        identity,
        group,
        access,
        members,
        name,
        since: Date.now(),
        afterEventId: this.store.lastEventId(target.sid),
      };
      this.store.continuitySave(kind, key(route), binding);
      this.ctx.record(
        target.sid,
        '飞书',
        group
          ? '本人已批准单任务群接管，范围为' +
              { owner: '仅本人', selected: '指定成员', all: '全部获准成员' }[access]
          : '已绑定本人私聊话题',
      );
      return binding;
    });
    const headline = '已接管「' + target.title + '」';
    const view = card(
      headline +
        '\n' +
        (group ? '在这里 @机器人 发送要求。群内消息对全群可见。' : '直接在本话题中发文字继续。') +
        '\n长期绑定，直到解除或原授权失效。未启动执行。',
      ...this.controls(b),
    );
    if (!creating && !group) return view;
    try {
      await this.ctx.deliver(this.incoming(b), view);
    } catch {
      return {
        unconfirmed: true,
        ...card(
          '绑定已保存，入口提示投递未确认。请查看原聊天，不要重复申请。',
          action('我的接管入口', 'bound list'),
        ),
      };
    }
    return card(
      headline +
        (group ? '，请在对应群话题 @机器人 发送要求。' : '，请进入对应话题发送要求。') +
        '未启动执行。',
      ...(await this.link(b)),
      action('我的接管入口', 'bound list'),
    );
  }

  private menu(m: Menu) {
    const start = m.page * 3,
      items = m.items.slice(start, start + 3);
    const button = (label: string, value: string) =>
      action(label, 'topic-pick ' + m.id + ' ' + value);
    return card(
      [
        '请选要接管到话题的工作台任务，回复序号也可以。仅绑定，后续要求请进入话题发送。',
        ...items.map(
          (t, i) =>
            i +
            1 +
            '. ' +
            t.path +
            ' · ' +
            t.status +
            ' · ' +
            new Date(t.created).toLocaleString('zh-CN'),
        ),
      ].join('\n'),
      ...items.map((t, i) => button(i + 1 + '. ' + t.title, String(i + 1))),
      ...(start ? [button('上一页', 'prev')] : []),
      ...(start + items.length < m.items.length ? [button('下一页', 'next')] : []),
      button('取消选择', 'cancel'),
    );
  }
  private async start(msg: Incoming, query: string) {
    const dm = root(msg.route),
      create = !msg.route.thread;
    const current = /^接管\s*(?:当前|这个|刚才的)(?:会话|任务)?$/.test(query);
    const focus = current ? this.ctx.current(dm) : undefined;
    const items = await this.ctx.targets(dm, current ? '接管 ' + (focus ?? '') : query);
    const item = items[0];
    if (!item)
      return card(
        '没有找到可在话题中接管的工作台任务。请在此机器人的本人私聊主窗口发送“我的任务”核对名称和授权，未关联时先发送“关联工作台”。',
      );
    const actor = routeKey(msg.route);
    const m: Menu = { id: code(), actor, expires: Date.now() + duration, page: 0, items, create };
    if (items.length === 1 && (item.clear || item.sid === focus) && !clues(query).draft) {
      this.store.continuitySave('choosing', hash(actor), undefined);
      return this.bind(
        dm,
        create ? { ...dm, thread: '@new' } : msg.route,
        item,
        false,
        'owner',
        [],
        '',
      );
    }
    this.store.continuitySave('choosing', hash(actor), { topic: m.id, expires: m.expires });
    this.store.continuitySave('lark-topic-menu', hash(actor), m);
    return this.menu(m);
  }
  private pick(msg: Incoming, text: string, cmd?: string) {
    const actor = routeKey(msg.route),
      k = hash(actor);
    const m = this.store.continuityGet<Menu>('lark-topic-menu', k);
    const choice = this.store.continuityGet<{ topic?: string }>('choosing', k);
    const [id, value] = cmd?.split(' ') ?? [];
    const named = text.match(
      /^(?:请|帮我)?(?:选|选择|就选)?(.+?)(?:下的|里的|的)?那(?:个|项)$/u,
    )?.[1];
    const hits =
      named && m
        ? m.items
            .slice(m.page * 3, m.page * 3 + 3)
            .map((t, i) => ({ t, i }))
            .filter(({ t }) => t.path.split(' / ').some((s) => normalize(s) === normalize(named)))
        : [];
    const reply =
      value ??
      ({ 下一页: 'next', 上一页: 'prev', 取消选择: 'cancel' } as Record<string, string>)[text] ??
      ordinal(text) ??
      (named ? (hits.length === 1 ? hits[0]!.i + 1 : 0) : undefined);
    if (!cmd && (!choice?.topic || reply === undefined)) return;
    if (
      !m ||
      m.actor !== actor ||
      choice?.topic !== m.id ||
      (cmd && id !== m.id) ||
      m.expires <= Date.now()
    )
      return card('选择已过期，请重新申请话题接管。');
    if (reply === 'next' || reply === 'prev') {
      const page = m.page + (reply === 'next' ? 1 : -1);
      if (page < 0 || page * 3 >= m.items.length) return this.menu(m);
      m.page = page;
      m.id = code();
      this.store.continuitySave('choosing', k, { topic: m.id, expires: m.expires });
      this.store.continuitySave('lark-topic-menu', k, m);
      return this.menu(m);
    }
    const target = m.items[m.page * 3 + Number(reply) - 1];
    if (reply !== 'cancel' && (!target || !/^[123]$/.test(String(reply)))) return this.menu(m);
    this.store.continuitySave('lark-topic-menu', k, undefined);
    this.store.continuitySave('choosing', k, { closedUntil: Date.now() + duration, expires: 0 });
    if (reply === 'cancel' || !target) return card('已取消选择，原会话保持不变。');
    return this.bind(
      root(msg.route),
      m.create ? { ...msg.route, thread: '@new' } : msg.route,
      target,
      false,
      'owner',
      [],
      '',
    );
  }
  private async list(dm: Route, page: number) {
    const bindings = this.all()
      .filter((b) => sameChat(b.owner, dm) && this.ctx.identity(dm) === b.identity)
      .sort((a, b) => b.since - a.since);
    const start = page * 4,
      items = bindings.slice(start, start + 4);
    if (!items.length)
      return card('没有更多接管入口。发送“在新话题中接管 任务名”，或去目标群 @机器人 接管。');
    const links = await Promise.all(
      items.map((b, i) =>
        this.ctx.describe(b) ? this.link(b, '进入第 ' + (i + 1) + ' 项话题') : [],
      ),
    );
    const lines = items.map((b, i) => {
      const detail = this.ctx.describe(b);
      return i + 1 + '. ' + (detail?.title ?? '授权已失效') + '\n' + locationLabel(b);
    });
    return card(
      '已绑定的话题与群聊 · 共 ' + bindings.length + ' 项\n' + lines.join('\n'),
      ...items.flatMap((b, i) => [
        ...links[i]!,
        action('解除第 ' + (i + 1) + ' 项', 'bound remove ' + b.id),
      ]),
      ...(page > 0 ? [action('上一页', 'bound list ' + (page - 1))] : []),
      ...(start + 4 < bindings.length ? [action('下一页', 'bound list ' + (page + 1))] : []),
    );
  }
  private remove(msg: Incoming, cmd: string, here?: LarkBinding) {
    const [op, id] = cmd.split(' ');
    const b = this.all().find((b) => b.id === id);
    const owner =
      b && msg.route.sender === b.owner.sender && this.ctx.identity(b.owner) === b.identity;
    const fromDM = b && privateChat(msg) && !msg.route.thread && sameChat(msg.route, b.owner);
    if (!b || !owner || (!fromDM && here?.id !== id))
      return card('该入口已解除，或需要由原绑定人操作。');
    if (op !== 'unlink') {
      const label = locationLabel(b);
      return card(
        '解除 ' + label + ' 的接管？保留原任务和正在执行的工作，其他入口不变。',
        action('确认解除', 'bound unlink ' + b.id),
      );
    }
    this.store.continuitySave(kind, key(b.destination), undefined);
    this.ctx.record(b.sid, '飞书', '已解除' + (b.group ? '群' : '私聊话题') + '接管');
    return card('已解除该入口，工作台原任务已保留。');
  }
  private async children(msg: Incoming, b: LarkBinding) {
    const visible = this.all().filter(
      (child) =>
        child.identity === b.identity &&
        child.destination.conversation === b.destination.conversation &&
        child.destination.thread &&
        this.allowed(child, msg.route.sender),
    );
    const lines = visible.flatMap((child) => {
      const info = this.ctx.describe(child);
      return info?.parent === b.sid ? [{ child, info }] : [];
    });
    if (!lines.length)
      return card(
        '此聊天还没有你可操作的下级话题。请在主窗口发送“在新话题中接管 父任务下的子任务名”，群聊需 @机器人 并单独确认。',
      );
    const visibleItems = lines.slice(0, 6);
    const links = await Promise.all(
      visibleItems.map(({ child, info }) => this.link(child, '进入 ' + info.title)),
    );
    const items = visibleItems.map(({ info }) => '· ' + info.title + ' · ' + info.status);
    return card(
      '本聊天已接管的子任务' + (lines.length > 6 ? '（前 6 项）' : '') + '\n' + items.join('\n'),
      ...links.flat(),
    );
  }
  private bound(msg: Incoming, b: LarkBinding, text: string, command?: string) {
    const [op, id] = command?.split(' ') ?? [];
    if (!this.allowed(b, msg.route.sender)) return card('未获该入口的操作权限，请联系绑定人。');
    const detail = this.ctx.describe(b);
    if (!detail)
      return card(
        '此入口的授权已失效，本条消息未提交。请由绑定人在本人私聊中发送“我的接管入口”核对。',
      );
    const controls = this.controls(b);
    if (msg.route.sender !== b.owner.sender) controls.pop();
    if (/^(?:查看|看看|有哪些|列出)?(?:下级任务|子任务)$/.test(text)) return this.children(msg, b);
    if (op === 'status' && id !== b.id) return card('旧按钮已失效，请重新发送“查看进展”。');
    if (op === 'status' || /^(?:查看|查询|看看|当前)?(?:任务)?(?:进展|进度|状态)$/.test(text)) {
      return card(
        '「' +
          detail.title +
          '」 · ' +
          detail.status +
          '\n' +
          (detail.latest ? '最近回复  ' + detail.latest : '接管后暂无新回复。'),
        ...controls,
      );
    }
    if (op === 'append' && id) {
      const pending = this.store.continuityGet<Confirmation>('lark-append', id);
      if (
        !pending ||
        pending.actor !== routeKey(msg.route) ||
        pending.binding !== b.id ||
        pending.version !== detail.version ||
        pending.expires <= Date.now()
      )
        return card('确认已过期或任务已更新，请重新发送要求。');
      this.store.continuitySave('lark-append', id, undefined);
      return card(this.ctx.submit(b, { ...msg, text: pending.text }, true), ...controls);
    }
    if (
      command ||
      !text ||
      /^\/tab(?:\s|$)/.test(text) ||
      /^(?:暂停|取消|停止|重启|恢复|结束|删除)(?:当前|这个)?任务$|^(?:审批|切换Agent|切换模型|新建任务|创建子任务)$/i.test(
        text,
      ) ||
      (intent(text) && !text.startsWith('继续'))
    )
      return card('此处只接收文字要求和“查看进展”。请在私聊主窗口管理任务。', ...controls);
    if (detail.confirm) {
      const token = code();
      const confirmation: Confirmation = {
        binding: b.id,
        version: detail.version,
        actor: routeKey(msg.route),
        expires: Date.now() + duration,
        text: msg.text,
      };
      this.store.continuitySave('lark-append', token, confirmation);
      return card(
        '追加工作会重新打开「' +
          detail.title +
          '」并使当前结论失效。确认提交？\n' +
          text.slice(0, 320),
        action('确认追加', 'bound append ' + token),
      );
    }
    return card(this.ctx.submit(b, msg, false), ...controls);
  }
  async handle(msg: Incoming): Promise<Card | null | undefined> {
    const r = msg.route;
    if (r.platform !== 'lark') return;
    const text = phrase(msg.text);
    const dm = privateChat(msg),
      group = !msg.direct && !!msg.groupMessage,
      main = dm && !r.thread;
    const binding = this.find(r);
    const req = request(text);
    const cmd = text.match(/^\/tab work (topic|topic-pick|group-review|bound)(?:\s+(.+))?$/);
    const remove = /^解除(?:话题|群|群聊)接管$/.test(text);
    const management = cmd || remove || text === '查看群接管申请' || text === '我的接管入口';
    const takeover = req && (req.create || group || (dm && !!r.thread));
    if (
      group &&
      !binding &&
      !management &&
      !takeover &&
      (this.groups.hasPending(r) ||
        (!r.thread && this.groups.hasPending({ ...r, thread: '@new' }))) &&
      !text.startsWith('/tab ')
    )
      return msg.groupMessage?.mentioned
        ? card('群接管还在等待本人私聊确认。这条消息未提交，请确认后再发送。')
        : null;
    if (group && !msg.groupMessage?.mentioned)
      return binding || takeover || management ? null : undefined;
    if (
      !binding &&
      !takeover &&
      !management &&
      (!dm ||
        (ordinal(text) === undefined &&
          !/那(?:个|项)$/.test(text) &&
          !['上一页', '下一页', '取消选择'].includes(text)))
    )
      return;
    if (!this.ctx.allowed(r)) return null;
    if (
      (msg.quoted && !(msg.topicReply && r.thread)) ||
      msg.unresolvedQuote ||
      msg.sessionAnchor ||
      msg.requiresExistingSession ||
      msg.attachments?.length
    ) {
      if (binding || management || takeover)
        return card('本条未提交。请直接在目标位置发送文字，不要引用其他消息或附带文件。');
      return;
    }
    const args = cmd?.[2] ?? '';
    if (cmd?.[1] === 'group-review' || text === '查看群接管申请')
      return main
        ? this.groups.review(msg, args)
        : card('请在此机器人的本人私聊主窗口核对群接管申请。');
    if (text === '我的接管入口' || (cmd?.[1] === 'bound' && /^list(?: \d+)?$/.test(args)))
      return main
        ? this.list(r, Number(args.split(' ')[1] ?? 0))
        : card('请在此机器人的本人私聊主窗口发送“我的接管入口”。');
    if (remove || (cmd?.[1] === 'bound' && /^(?:remove|unlink) /.test(args)))
      return this.remove(msg, remove ? 'remove ' + binding?.id : args, binding);
    if (cmd?.[1] === 'topic-pick' || (!cmd && !binding && !takeover && dm)) {
      const picked = dm && this.pick(msg, text, cmd?.[2]);
      if (picked) return picked;
      if (cmd) return card('请回到发起接管的本人私聊中选择任务。');
    }
    if (cmd?.[1] === 'topic') {
      if (!main || !/^[\da-f-]{36}$/.test(args)) return card('请在本人私聊主窗口发起话题接管。');
      return this.start(msg, '接管 ' + args);
    }
    if (takeover && req) {
      if (binding && !req.create)
        return card('这里已有接管任务。请发送“查看进展”，或另开话题接管其他任务。');
      if (group) {
        if (req.create && r.thread) return card('请在群聊主窗口 @机器人 发起新话题接管。');
        return this.groups.request(
          { ...msg, quoted: false, route: req.create ? { ...r, thread: '@new' } : r },
          req.query,
        );
      }
      if (dm && !(req.create && r.thread)) return this.start(msg, req.query);
      return card('请在此机器人的本人私聊主窗口发送“在新话题中接管 任务名”。');
    }
    if (!binding) return cmd ? card('入口已失效，请重新核对。') : undefined;
    if (binding.group ? !group : !dm) return null;
    try {
      return this.bound(msg, binding, text, cmd?.[1] === 'bound' ? args : undefined);
    } catch (error) {
      return card(
        group
          ? '未能提交要求，请由绑定人在本人私聊或工作台核对任务状态及授权。'
          : error instanceof Error
            ? error.message
            : '未能提交要求。',
      );
    }
  }
}
