import { privateInput } from '../chat-takeover.js';
import type { Incoming, ManagementButton, Interaction } from '../types.js';
import { statusText } from '../task-status.js';
import { type Node, type Snapshot, type Card, type Offer } from './types.js';
import { under, permits } from './tree.js';
export const button = (label: string, command: string): ManagementButton => ({
  label: label.slice(0, 32),
  command: '/tab work' + (command ? ' ' + command : ''),
});
export const card = (text: string, ...buttons: ManagementButton[]): Card => ({ text, buttons });
export const title = (n: Node) => n.title.replace(/[\r\n]/g, ' ').slice(0, 60);
export function path(visible: Node[], n: Node) {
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
const names = {
  send: '补充',
  child: '拆分',
  report: '回传',
  approve: '审批与答题',
  settings: '设置与接力',
  control: '暂停与取消',
};
export function status(n: Node) {
  if (n.grant && !n.grant.active) return '可接续';
  const current = n.presentation?.();
  return current ? statusText(current) : '已暂停';
}
export function short(rows: Node[], n: Node) {
  const short = n.s.id.slice(0, 8);
  return rows.filter((k) => k.s.id.startsWith(short)).length === 1 ? short : n.s.id;
}
export function description(n: Node) {
  return (
    (n.s.route.platform === 'local' ? '工作台' : '原聊天') +
    ' · ' +
    new Date(n.t?.createdAt ?? n.s.createdAt).toLocaleString('zh-CN', { hour12: false }) +
    ' 创建 · ' +
    (n.parent ? '子任务' : '主任务')
  );
}
export function paginate(rows: Node[], page: number, op: string, msg: Incoming) {
  const size = msg.route.platform === 'wecom' ? 2 : 5;
  const max = Math.max(1, Math.ceil(rows.length / size));
  const index = Math.max(1, Math.min(max, Number.isSafeInteger(page) ? page : 1));
  const items = rows.slice((index - 1) * size, index * size);
  const nav: ManagementButton[] = [];
  if (index > 1) nav.push(button('上一页', op + ' ' + (index - 1)));
  if (index < max) nav.push(button('下一页', op + ' ' + (index + 1)));
  return { items, nav, footer: max > 1 ? ' · ' + index + '/' + max : '' };
}

export function claimCard(
  rows: Node[],
  n: Node,
  tree: Snapshot,
  msg: Incoming,
  page: number,
  claim: ManagementButton,
) {
  const id = short(rows, n);
  const g = n.grant!;
  const anchor = n;
  const affected = rows.filter((k) => k.grant?.id === g.id && under(tree, k, n.s.id));
  const children = paginate(
    affected.filter((k) => k.parent === n.s.id),
    page,
    'open ' + id,
    msg,
  );
  return card(
    '接手「' +
      title(anchor) +
      '」 · ' +
      affected.length +
      ' 个节点' +
      (g.future ? '，含未来下级' : '') +
      '\n' +
      ['查看', ...g.rights.map((r) => names[r])].join(' · ') +
      (anchor.s.route.platform === 'local' ? '' : '\n执行结果仍会发回原私聊。') +
      '\n确认只开放入口，不启动执行。',
    claim,
    ...children.items.map((k) => button('仅查看 · ' + title(k), 'open ' + short(rows, k))),
    ...children.nav,
    button('返回目录', ''),
  );
}

interface NodeDetails {
  latest?: { at: number; text: string };
  pending: number;
  report?: ManagementButton;
  startParent?: ManagementButton;
  focused: boolean;
}
export function nodeCard(rows: Node[], n: Node, msg: Incoming, page: number, details: NodeDetails) {
  const { latest, pending, report, startParent, focused } = details;
  const id = short(rows, n),
    label = path(rows, n);
  const children = rows.filter((k) => k.parent === n.s.id),
    parent = rows.find((k) => k.s.id === n.parent);
  const { items, nav, footer } = paginate(children, page, 'open ' + id, msg);
  const state = status(n);
  const notes = [
    label + '  ·  ' + id,
    n.s.agent + ' · ' + (n.s.settings?.model ?? '默认模型') + ' · ' + state,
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
    ...items.map((k) => '↳ ' + title(k) + ' · ' + status(k) + ' · ' + short(rows, k)),
  ].filter(Boolean);
  const buttons: ManagementButton[] = [];
  if (pending && permits(n, 'approve'))
    buttons.push(button('处理待办 · ' + pending, 'requests ' + id));

  if (report) buttons.push(report);
  if (startParent) {
    notes.push('启动上级后将发送「请核验已回传的子任务成果」。');
    buttons.push(startParent);
  }
  buttons.push(...items.map((k) => button('↳ ' + title(k), 'open ' + short(rows, k))), ...nav);
  if (permits(n, 'send')) {
    buttons.unshift(button('补充要求', 'send ' + id));
    if (privateInput(msg)) {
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
  if (permits(n, 'child') && (!n.grant || n.grant.future))
    buttons.push(button('新增子任务', 'child ' + id));
  if (permits(n, 'settings')) buttons.push(button('执行设置', 'settings ' + id));
  if (n.t && n.s.taskId && permits(n, 'control')) buttons.push(button('任务操作', 'control ' + id));
  if (parent) buttons.push(button('返回上级', 'open ' + short(rows, parent)));
  buttons.push(button('我的任务', ''));
  return card(notes.join('\n'), ...buttons);
}

export function directoryCard(
  rows: Node[],
  op: string,
  args: string[],
  msg: Incoming,
  waiting: ReadonlySet<string>,
  linked: boolean,
  hasUpdates: (sid: string) => boolean,
) {
  const pending = op === 'pending',
    q = op === 'search' ? args.join(' ').toLowerCase() : '';
  const concerns = (n: Node) => {
    const p = n.presentation?.();
    return (!n.grant || n.grant.active) && (p?.state === 'attention' || p?.action === 'review');
  };
  const roots = rows.filter((n) =>
    pending
      ? concerns(n)
      : q
        ? title(n).toLowerCase().includes(q)
        : !rows.some((k) => k.s.id === n.parent),
  );
  const weight = (n: Node) => (waiting.has(n.s.id) ? 2 : concerns(n) ? 1 : 0);
  roots.sort((a, b) => weight(b) - weight(a) || b.s.updatedAt - a.s.updatedAt);
  const { items, nav, footer } = paginate(
    roots,
    Number(args[0]),
    pending ? 'pending' : 'list',
    msg,
  );
  const text = [
    (pending ? '待我处理' : '我的任务') + ' · ' + roots.length + footer,
    ...items.map((n) => {
      const unread = hasUpdates(n.s.id);
      return (
        path(rows, n) + ' · ' + status(n) + ' · ' + short(rows, n) + (unread ? ' · 有更新' : '')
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
    ...items.map((n) => button(title(n), 'open ' + short(rows, n))),
    ...nav,
    pending ? button('我的任务', '') : button('待我处理', 'pending'),
    button('新建主任务', 'new'),
    ...(privateInput(msg)
      ? [
          button('查找工作台任务', 'takeover'),
          button('关联与申请状态', 'link'),
          ...(linked ? [button('解除本人关联', 'unlink')] : []),
        ]
      : []),
  );
}

export function requestsCard(
  n: Node,
  id: string,
  requests: Interaction[],
  buttons: ManagementButton[],
) {
  if (!requests.length)
    return card('当前没有可操作的请求。授权前的待办请在原入口处理。', button('刷新', 'open ' + id));
  const r = requests[0]!;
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

export function offerCard(rows: Node[], n: Node, id: string, a: Offer, cancel: ManagementButton) {
  const g = n.grant;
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
  const text = [
    enroll ? '工作台邀请 · ' + title(n) : path(rows, n),
    description(n),
    (n.s.agent === 'codex' ? 'Codex' : n.s.agent) + ' · ' + status(n),
    ...(!enroll && children.length
      ? ['可见子任务 ' + children.length + ' 个，已完成 ' + done + ' 个']
      : []),
    ...(enroll
      ? ['确认后，此飞书私聊仅可查看和补充这一项任务。', '不开放其他或今后新建的任务，不主动推送。']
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

export function controlCard(affected: Node[], ...buttons: ManagementButton[]) {
  return card(
    '影响分支 · ' +
      affected.length +
      ' 个节点\n' +
      affected.map(title).join(' / ') +
      '\n取消不可恢复，操作前请核对范围。',
    ...buttons,
  );
}
