import type { Incoming, Route, ManagementButton } from './types.js';
import type { Store } from './store.js';
import { searchTasks } from './task-search.js';

export type Personal = { workspace: string; version: string; approve: boolean };
export type Link = { id: string; route: Route; at: number; personal?: Personal; identity?: string };
export type Invitation = {
  id: string;
  route: Route;
  identity: string;
  expires: number;
  sid: string;
  title: string;
  revision: string;
};
export type RootPolicy = {
  workspace: string;
  private: boolean;
  createdAt: number;
  origin: string;
  owners: { link: string; version: string }[];
};
export type Verification = {
  id: string;
  route: Route;
  phrase: string;
  at: number;
  expires: number;
  query: string;
  state: 'pending' | 'approved' | 'denied';
  sid?: string;
  grant?: string;
};
export type Focus = {
  sid: string;
  grant?: string;
  stage?: string;
  expires: number;
  guard?: boolean;
  revision: string;
};
export type Offer = {
  actor: string;
  expires: number;
  query: string;
  draft: string;
  recent: boolean;
  matches: { sid: string; version: string }[];
  roots: boolean;
  page: number;
  selected?: string;
  fromParent?: string;
  continuous?: boolean;
  compose?: ManagementButton;
  receipt?: { sid: string; grant?: string };
};
export function privateInput(msg: Incoming) {
  return msg.direct === true && !msg.groupMessage && msg.route.platform !== 'local';
}
const preamble = /^(?:请问|请|麻烦你?|帮我|可以|能否|能不能|我想要?|我要|给我|一下|，|,|\s)*/;
const handoff = /^(?:接管|接手|接续|切换(?:任务)?[到至]|切回|切到|继续)(?:一下)?/;
const find = /^(?:找回|找一下|找下|查找|搜索|打开|查看)(?:一下)?/;
const targetOf = (command: string) =>
  command.replace(handoff.test(command) ? handoff : find, '').trim();
// Keep source words that are actually part of a title, e.g. “工作台优化”.
const workbenchSource =
  /(?:在|从)(?:工作台|网页|电脑|桌面)(?:端)?[上里中]?|(?:工作台|网页|电脑|桌面)(?:端)?(?:[上里中]|(?=的|创建|新建|所有|全部|任务|[\s「“"]|$))/;
const phrase = (text: string) =>
  text
    .trim()
    .replace(/[。！？?!]+$/u, '')
    .trim();
// Do not treat a general financial query as a command. Only accept the narrow
// dictation mistake followed by an explicit workbench task lookup.
const dictated =
  /^帮我借款[，,\s]*(?=(?:刚才|刚刚|今天|昨天)?在(?:电脑|工作台|网页|桌面)上?(?:创建|新建)的[^，,。！？\n]{1,60}任务$)/;

// Only treat a complete directory question as navigation. For instance,
// “查看我的任务” and “查看我的任务为什么失败” have different destinations.
function directory(command: string) {
  const request = command.replace(/\s+/gu, '');
  if (request === '任务') return;
  const subject = request
    .replace(/^(?:看一下|看看|看下|显示|查看|列出|列一下|打开)(?:一下)?/, '')
    .replace(/^(?:现在|目前|当前|我(?:的|在)?|在)*/, '')
    .replace(/(?:呢|吧|啊)$/, '');
  const local = subject.replace(
    /^(?:有哪些|有什么|所有|全部)?(?:工作台|电脑|网页|桌面)(?:端)?[上里中]?(?:创建|新建)?的?/,
    '',
  );
  const tasks = local.replace(/^(?:我的?|现在|目前|当前|都)*/, '');
  if (
    /^(?:还有|有)?(?:哪些|什么)?(?:待办(?:事项|任务)?|待处理的任务|子?任务需要我处理)$/.test(
      tasks,
    ) ||
    tasks === '待我处理'
  )
    return 'pending';
  if (
    /^(?:还?有)?(?:哪些|什么|所有|全部)?(?:(?:可以|能|可)(?:接管|接手|继续|接续)的?)?任务(?:列表|目录|有哪些|可以接管|可以继续)?$/.test(
      tasks,
    ) ||
    /^(?:可以|能)?(?:接管|接手|继续|接续)哪些任务$/.test(tasks)
  )
    return local === subject ? 'list' : 'web';
}

// “切换到” also introduces ordinary coding and settings requests.
const settings =
  /^(?:(?:codex|claude|opencode|trae)\b|gpt-|模型|目录|分支|深色|浅色|暗色|中文|英文)|(?:分支|模式|模型|目录|环境|主题|版本)$/i;
const taskName = /^(?:[「“"]|[a-z0-9]+\s*型)/i;

// A path or execution setting belongs to the workspace/agent router. Explicit
// “接管 上级 / 下级” remains available for task paths.
function settingSwitch(command: string) {
  if (!command.startsWith('切')) return false;
  const target = targetOf(command);
  return (
    settings.test(target) ||
    /[\\/]|^(?:工作区|工作目录|当前目录|项目目录|本地目录|路径|环境|cwd\b)/i.test(target)
  );
}
export function intent(input: string, natural = true) {
  const q = phrase(input);
  if (/^(退出|结束|停止)连续对话$/.test(q)) return 'exit';
  if (/^(?:关联工作台|绑定工作台|查看邀请|首次关联)$/.test(q)) return 'link';
  if (/^(?:查看申请|申请状态|查看申请状态|检查验证结果|查看接管申请|查看接续申请)$/.test(q))
    return 'tracking';
  if (/^(查看|检查|处理)?(接续|接管)(申请|验证)$/.test(q)) return 'verify';
  if (dictated.test(q)) return 'takeover ' + q.replace(dictated, '接管');
  const command = q.replace(preamble, '');
  // Existing channel commands retain their preview behavior. In particular
  // “切换至 …” in a group may be a directory change for that chat.
  if (!natural) {
    if (/^(?:看一下|查看|看看)?(?:当前)?有哪些子任务需要我处理$/.test(q)) return 'pending';
    if (
      /^(?:接管|接手|接续)/.test(command) ||
      (/^(?:继续|找回|切回|找一下|查找|搜索|打开)/.test(command) &&
        /(?:任务|会话|规划)$/.test(command) &&
        /刚才|刚刚|今天|昨天|上次|上午|下午|之前|电脑|工作台|网页|桌面|那个|的/.test(command)) ||
      /^我之前.+[，,]\s*继续那个任务$/.test(q)
    )
      return 'takeover ' + q;
    return;
  }
  const browse = directory(command);
  if (browse) return browse;
  const target = targetOf(command);
  if (settingSwitch(command)) return;
  const named = taskName.test(target.normalize('NFKC'));
  const contextual =
    /^(?:我在|刚才|刚刚|今天|昨天|上次|上午|下午|之前|那个|(?:在|从)?(?:电脑|工作台|网页|桌面))/.test(
      target,
    ) && /(?:任务|会话|规划)$/.test(target);
  if (
    (handoff.test(command) && !command.startsWith('继续')) ||
    // Bare “继续…” can be a normal instruction to the active agent. Only use
    // a strong task cue here. The caller can still check an exact saved title.
    ((command.startsWith('继续') || find.test(command)) && (named || contextual)) ||
    (/^(?:查找|搜索|找一下|找下|找回)/.test(command) &&
      /^(?:任务|会话)\s*[:： ]?\s*\S|(?:任务|会话|规划)$/.test(target)) ||
    /^我之前.+[，,]\s*继续(?:那个|这个)任务$/.test(q)
  )
    return 'takeover ' + q;
}

// An exact search is still only a search. An explicit handoff is also needed
// before the caller can switch the destination of the user's next message.
export function wantsTakeover(input: string) {
  const command = phrase(input).replace(preamble, '');
  if (!handoff.test(command) || settingSwitch(command)) return false;
  const q = clues(input);
  return !q.draft && !q.browse && (!!q.terms || (q.web && !!q.from));
}

export function clues(input: string, now = Date.now()) {
  const raw = phrase(input);
  const split = raw.match(
    /^(.+?)(?:并且?|然后|接着|[，,])\s*((?:执行|请|帮我|补充|整理|列出|推进|检查|修改|继续(?!那个任务|这个任务)).+)$/s,
  );
  const query = (split?.[1] ?? raw).trim();
  const day = new Date(now);
  day.setHours(0, 0, 0, 0);
  const start = day.getTime(),
    hour = 3600_000;
  const recent = /刚才|刚刚/.test(query);
  const from = recent
    ? now - 30 * 60_000
    : /昨天/.test(query)
      ? start - 24 * hour
      : /下午/.test(query)
        ? start + 12 * hour
        : /今天|上午|今早/.test(query)
          ? start
          : 0;
  const to = /昨天/.test(query) ? start : /上午|今早/.test(query) ? start + 12 * hour : now + 1;
  const web = workbenchSource.test(query);
  const roots = /只看主任务|所有主任务/.test(query);
  // Strip the leading command just once. In "接管订单接管", the second
  // "接管" belongs to the title. Keep the full title before removing a generic
  // noun so that an actual task called "支付任务" can win over "支付".
  const command = query.replace(dictated, '接管').replace(preamble, '');
  const target = targetOf(command);
  const title = target
    .replace(/^我(?:的|(?=在|刚才|刚刚|今天|昨天|之前))/, '')
    .replace(/^(?:任务|会话)\s*[:：]\s*/, '')
    .replace(workbenchSource, ' ')
    .replace(
      /我?之前让你|研究过|[，,]继续那个任务|[，,]继续这个任务|刚才|刚刚|今天|昨天|上午|下午|今早|上次推进的?|上次|(?:新?创建|新建|建好)的?|那个|这个|关于|的问题|[「」“”"。？！，,]/g,
      ' ',
    )
    .trim()
    .replace(/^的\s*/, '');
  const terms = title
    .replace(/(?:所有|只看)?(?:主|子)?任务|会话|规划/g, ' ')
    .replace(/(^|\s)(?:的|在|所有|一下|里的|中|里|全部)(?=\s|$)/g, ' ')
    .trim()
    .replace(/的$/, '')
    .replace(/\s+/g, ' ');
  const browse = dictated.test(raw) || roots || /所有|全部|哪些|列表|目录/.test(target);
  return { terms, title, web, roots, from, to, recent, browse, draft: split?.[2] ?? '' };
}
export type Searchable = {
  key: string;
  title: string;
  objective: string;
  path: string;
  created: number;
  activity: number;
  web: boolean;
  root: boolean;
};
const compactType = (value: string) =>
  value.replace(/([A-Za-z0-9Ａ-Ｚａ-ｚ０-９])\s*型\s*/g, '$1型');
export const normalize = (value: string) =>
  compactType(value.normalize('NFKC')).toLowerCase().trim().replace(/\s+/gu, ' ');
const designations = (value: string): string[] => normalize(value).match(/\b[a-z0-9]+型/g) ?? [];
type Clues = ReturnType<typeof clues>;
const eligibleFor = (row: Searchable, q: Clues) =>
  (!q.web || row.web) && (!q.roots || row.root) && row.created >= q.from && row.created < q.to;

// Resolve an explicit parent only against the visible path supplied by the
// caller. A user may omit ancestors before that parent.
function requestedPath(value: string) {
  const parts = value.split(/下(?:面)?的(?:子任务)?[:：]?|\//u).map(normalize);
  if (parts.length > 1 && parts.every(Boolean)) return parts.join(' / ');
}
function atPath(row: Searchable, requested: string) {
  const path = normalize(row.path);
  return path === requested || path.endsWith(' / ' + requested);
}

// Call only after ranking the authorized candidates and finding exactly one.
// A partial set of matching search tokens alone never redirects a conversation.
export function clearMatch(row: Searchable, q: Clues) {
  if (q.draft || q.browse || !eligibleFor(row, q)) return false;
  const terms = normalize(q.terms);
  if (!terms) return q.web && !!q.from;
  const title = normalize(row.title);
  if (title === normalize(q.title) || title === terms) return true;
  const path = requestedPath(terms);
  if (path) return atPath(row, path) || atPath(row, requestedPath(q.title) ?? path);
  if (/^[a-f0-9-]{8,36}$/.test(terms) && row.key.startsWith(terms)) return true;
  if (terms.length < (q.web || q.from ? 2 : 3)) return false;
  return title.includes(terms) || (terms.length >= 4 && normalize(row.objective).includes(terms));
}
// Inputs are already filtered by the caller. Deliberately omit sessionId, reports,
// criteria and history, even when the user could read some of those separately.
export async function rank(rows: Searchable[], store: Pick<Store, 'searchMessages'>, q: Clues) {
  const eligible = rows
    .filter((x) => eligibleFor(x, q))
    .sort((a, b) => b.activity - a.activity || b.created - a.created);
  if (!q.terms) return eligible.map((x) => x.key);
  const terms = normalize(q.terms);
  for (const title of new Set([normalize(q.title), terms])) {
    const path = requestedPath(title);
    const exact = eligible.filter((x) => normalize(x.title) === title || (path && atPath(x, path)));
    if (exact.length) return exact.map((x) => x.key);
  }
  if (requestedPath(terms)) return [];
  if (/^[a-f0-9-]{6,36}$/.test(terms)) {
    const byCode = eligible.filter((x) => x.key.startsWith(terms));
    if (byCode.length) return byCode.map((x) => x.key);
  }
  // Generic word segmentation can discard a single letter such as "A", leaving
  // only "开发". Require the requested model designation before fuzzy scoring.
  const required = designations(terms);
  function matching(field: 'objective' | 'path') {
    if (!required.length) return eligible;
    return eligible.filter((x) => {
      const inTitle = designations(x.title);
      const identifiers = inTitle.length ? inTitle : designations(x[field]);
      return required.every((id) => identifiers.includes(id));
    });
  }
  const fields = matching('objective').map((x) => ({
    key: x.key,
    title: compactType(x.title),
    objective: compactType(x.objective),
    criteria: '',
  }));
  const hits = await searchTasks(fields, store, terms);
  const paths = terms.includes(' ')
    ? await searchTasks(
        matching('path').map((x) => ({
          key: x.key,
          title: normalize(x.path),
          objective: '',
          criteria: '',
        })),
        store,
        terms,
      )
    : [];
  return [...new Set([...hits, ...paths].map((x) => x.key))];
}

export function ordinal(text: string) {
  const number = text
    .normalize('NFKC')
    .match(
      /^(?:请|帮我)?(?:选|选择|就选|要|接管|切到)?\s*第?\s*([一二三四五六七八九两]|\d{1,2})\s*(?:个|项|条|号)?(?:任务)?$/u,
    )?.[1];
  if (!number) return;
  return Number.isNaN(Number(number))
    ? '零一二三四五六七八九'.indexOf(number.replace('两', '二'))
    : Number(number);
}
