import type { Manager } from '../manager.js';
import type { ExecutionPolicyController } from './execution-policy-controller.js';
import type { InteractionCoordinator } from './interaction-coordinator.js';
import { agentKindSchema } from '../agent-kind.js';
import { reportNotificationStatus } from '../report-notification.js';
import { agentPlansText } from '../agent-plans.js';
import { deliveryDeadline } from '../delivery-deadline.js';
import { compactionText } from '../maintenance-diagnostics.js';
import { approvalAnswer, isTurnScope, type ApprovalAction } from '../approval-decisions.js';
import { isTopicCoordinator } from '../topic-control.js';
import { type TaskRecord } from '../task-model.js';
import { groupModeInput, groupModeNames, type GroupMode } from '../group-mode.js';
import { sessionName, sessionListEntry } from '../session-title.js';
import { virtualSessions, sameChat, findChatSession } from '../virtual-sessions.js';
import {
  type AgentKind,
  type Channel,
  type Incoming,
  type ManagementButton,
  type Session,
  routeKey,
  agentKind,
} from '../types.js';
import { interactionText } from '../interactions.js';
import { currentSessionStatus, sessionSummary } from '../session-query.js';
import { sessionWorkspace } from '../session-workspace.js';
import { sessionIdentity } from '../session-identity.js';
import { creationOptions } from '../session-instructions.js';
import { instructionsText } from '../instructions-view.js';
import { sessionAttachments, attachmentList } from '../session-attachments.js';
import { toolsText } from '../tool-progress.js';
import { inspectInteraction, interactionDetailsText } from '../execution-records.js';
import { type ManagementIntent } from '../management-api.js';
import {
  managementRevision,
  commonSessionButtons,
  sessionHomeButtons,
  managementMenuPages,
  adminOnlyAction,
  adminMenuButtons,
  adminMenuPages,
} from '../management-view.js';

export interface CommandRouterContext extends Pick<
  Manager,
  | 'store'
  | 'interactions'
  | 'agentCatalog'
  | 'agentPlansSupported'
  | 'maintenanceInfo'
  | 'resetInfo'
  | 'resetSession'
  | 'startCompaction'
  | 'loopInfo'
  | 'stopLoop'
  | 'createSession'
  | 'setBotRole'
  | 'submit'
  | 'stop'
  | 'startInitial'
  | 'openSession'
  | 'closeSession'
  | 'detach'
  | 'attach'
> {
  config: Pick<
    Manager['config'],
    'channels' | 'defaultAgent' | 'defaultInstructions' | 'turnTimeoutMs' | 'workspaces'
  >;
  channels: ReadonlyMap<string, Channel>;
  tasks: Pick<
    Manager['tasks'],
    | 'describeBranch'
    | 'forSession'
    | 'describe'
    | 'acceptRoot'
    | 'cancel'
    | 'pause'
    | 'resume'
    | 'describeSelf'
    | 'isAncestor'
  >;
  topics: Pick<Manager['topics'], 'resume' | 'describe'>;
  continuity: Pick<Manager['continuity'], 'handle' | 'record'>;
  controls: Pick<Manager['controls'], 'refresh' | 'show'>;
  settings: Pick<Manager['settings'], 'load' | 'snapshot' | 'save'>;
  relay: Pick<
    Manager['relay'],
    'prepare' | 'confirm' | 'cancel' | 'resolveQueue' | 'resolveInput' | 'retryReport' | 'view'
  >;
  reports: Pick<Manager['reports'], 'document' | 'request' | 'readForTask' | 'experiences'>;
  policies: Pick<ExecutionPolicyController, 'command'>;
  interaction: Pick<InteractionCoordinator, 'answerFromSession'>;
  signal: AbortSignal;
  active(id: string): boolean;
  downloading(id: string): boolean;
  receiving(routeKey: string): boolean;
  canAdmin(message: Incoming): boolean;
  adminDenied(message: Incoming): Promise<void>;
  isManager(message: Incoming): boolean;
  visibleSessions(message: Incoming): Session[];
  sendManagement(
    message: Incoming,
    text: string,
    sessionId?: string,
    action?: string,
    buttons?: ManagementButton[],
    targetSessionId?: string,
  ): Promise<void>;
  sendWorkView(
    message: Incoming,
    result: { text: string; buttons: ManagementButton[] },
  ): Promise<void>;
  taskFromMessage(message: Incoming, objective: string): Promise<void>;
  handleMessage(message: Incoming): Promise<void>;
  switchWorkspace(message: Incoming, value: string): Promise<void>;
  groupManagement(
    message: Incoming,
    intent: ManagementIntent,
    source: 'slash',
    current?: Session,
  ): Promise<void>;
  groupMode(message: Incoming): GroupMode;
  childAgentDefault(message: Incoming): AgentKind;
  workspaceDefault(message: Incoming): string;
  childWorkspaceDefault(message: Incoming): string;
  newSession(
    message: Incoming,
    agent: AgentKind,
    alias: string,
    current?: Session,
    task?: string,
    instructions?: string,
  ): Promise<Session>;
  requestAttachments(
    session: Session,
    message: Incoming,
    selection?: string,
  ): Promise<string | undefined>;
  receiveAttachments(session: Session, message: Incoming, notify: boolean): Promise<void>;
  renameSessionTask(session: Session, raw: string): void;
  channelContext(
    message: Incoming,
    previous?: Session['channelContext'],
  ): Session['channelContext'];
  sendParentReport(session: Session, summary?: string): string;
}

const HELP = `tab-ai 管理命令（不会发送给 agent）：
/tab menu — 本会话设置（仅当前 session）
/tab admin — 管理员 BOT 单聊：会话管理中心
/tab reset — 确认后重置为新上下文，旧会话与历史保留
/tab compact [start] — 查看或执行原生上下文压缩（保留同一会话）
/tab loops [stop <ID>] — 查看或停止已接通的自动循环 / 持续目标
/tab task <目标> — 新建独立主任务，自动拆分和验收子任务
/tab tasks — 查看本任务树或本聊天的主任务
/tab work — 我的任务、聊天接续、分支与待办
/tab task-to <任务短ID> 内容 — 定向补充要求
/tab task-accept <主任务ID> <交付版本> — 验收指定版本并归入历史
/tab task-pause|task-resume|task-cancel [任务ID] — 暂停、继续或取消任务树
/tab new [codex|claude|opencode|traecli|agy|pi] [工作区别名] — 飞书新建独立话题与会话
/tab topic [codex|claude|opencode|traecli|agy|pi] [工作区别名] — 同 /tab new
/tab init [codex|claude|opencode|traecli|agy|pi] [工作区别名] — 首次初始化主会话，不执行任务
创建命令可追加 --instructions 附加指令（支持多行；首次任务开始后固定）
/tab workspace [目录] — 查看或切换当前主会话工作目录（保留旧历史）
/tab instructions — 查看当前会话的附加指令
/tab topics [status|resume] — 查看关联话题与交付摘要
/tab report send [摘要|final 最终摘要] — 明确向父会话回传当前报告或指定摘要
/tab begin — 开始卡片中等待初始化的首个任务
/tab status — 当前会话与等待项
/tab main — 查询本聊天中你的主会话管理 ID 和原生 Agent ID
/tab pending — 查看待回答问题及文字命令
/tab inbox [短ID|dismiss 短ID] — 查看钉钉未处理或中断原文，或确认清理中断记录
/tab group-mode [mention|context|auto] — 查看或设置本飞书群的行为模式
/tab bot-role <BOT_ID> manager|scoped — Manager 修改 BOT 角色
/tab bots — 管理员 BOT 单聊：查看 BOT 与角色
/tab list — 管理员 BOT 单聊：会话列表
/tab manage <ID> status|history|tools|close|open|stop — 管理可见会话
/tab rename <名称> — 修改当前任务和会话的标题（不发送给 Agent）
/tab sessions — 可见会话数量与状态
/tab use <会话ID> — 切换历史会话；微信显示该会话的引用入口
/tab to <会话ID或main> 内容 — 微信、企微、钉钉单次定向发送，不改变主会话
/tab stop — 中断当前任务
/tab close — 归档当前任务，关闭会话并保留历史
/tab open — 取消归档，重新打开会话，不自动执行
/tab card — 显示或刷新会话管理卡片
/tab settings — 打开当前会话的模型 / 思考深度设置面板
/tab relay — Agent 接力预览、确认与执行阶段（同一任务，新原生上下文）
/tab history — 查看最近对话
/tab tools [序号] — 查看最近一轮工具调用、状态和结果
/tab files — 查看附件及下载状态；/tab files download <序号|all> 按需下载；/tab files sync 仅同步旧附件列表
/tab approve <请求ID> allow|session|class <授权ID>|directory <授权ID>|deny|cancel — 本次、本会话或本轮授权
/tab approval [策略|clear|grants|pause|resume] — 当前会话审批策略与临时授权
/tab todos — 查看 Agent 原生待办与执行步骤
/tab answer <请求ID> {"问题ID":["答案"]} — 回答原生提问
/tab last — 重发最近一轮结果（不重新执行）
/tab detach — 交还原生终端
/tab attach — 从原生终端交回（先退出原生 CLI）
/tab help — 帮助
主对话复用同一会话；飞书、微信可直接说“新开一个话题”或“新开一个 session”。
“新开一个话题：任务内容”会在新话题执行该任务；飞书先在卡片选择工作目录、设置附加指令，或使用当前设置直接开始。
也支持“新开一个话题，用于任务内容”或“新开一个话题，帮我完成任务”。
群内可 @BOT 说“把本群改成 context”或“这个群现在是什么模式”，由系统管理接口处理。
其他普通消息原样交给 agent；群聊参考仅在显式配置 context / auto 后提供。`;

function chatTask(ctx: CommandRouterContext, message: Incoming, reference?: string): TaskRecord {
  const current = ctx.store.current(message.route),
    own = current && ctx.tasks.forSession(current.id);
  if (!reference && own) return own;
  const candidates = ctx.store
    .taskRecords()
    .filter(
      (t) =>
        sameChat(t.route, message.route) &&
        reference &&
        /^[a-f0-9-]{6,36}$/.test(reference) &&
        t.id.startsWith(reference),
    );
  if (candidates.length !== 1)
    throw new Error('请在任务话题使用，或提供本聊天中属于你的唯一任务短 ID');
  return candidates[0]!;
}

export async function routeChatCommand(
  ctx: CommandRouterContext,
  message: Incoming,
  current?: Session,
): Promise<void> {
  const [, rawAction = 'help', ...args] = message.text.trim().split(/\s+/);
  const action =
    rawAction === 'card'
      ? 'menu'
      : rawAction === 'loop'
        ? 'loops'
        : rawAction === 'compaction'
          ? 'compact'
          : rawAction;
  if (adminOnlyAction(action) && !ctx.canAdmin(message)) return ctx.adminDenied(message);
  if (action === 'work') {
    const result = await ctx.continuity.handle(message);
    return ctx.sendWorkView(message, result);
  }
  const reply = (text: string, buttons?: ManagementButton[]) =>
    ctx.sendManagement(message, text, current?.id, action, buttons);
  if (action === 'inbox') {
    const rows = ctx.store
      .inbox()
      .filter(
        (item) =>
          item.message.id !== message.id &&
          (['platform', 'account', 'conversation', 'sender'] as const).every(
            (key) => item.message.route[key] === message.route[key],
          ),
      );
    const dismiss = args[0] === 'dismiss';
    const requestedId = dismiss ? args[1] : args[0];
    const match = rows.filter((item) => item.id.startsWith(requestedId ?? ''));
    if (dismiss) {
      if (!requestedId || match.length !== 1)
        return reply('请使用 /tab inbox dismiss <唯一短ID> 确认清理一条中断记录。');
      return reply(
        ctx.store.dismissIncoming(match[0]!.id)
          ? '已清理该中断收件记录；不会重新执行，原消息去重回执仍保留。'
          : '只能清理中断记录；尚未处理或正在处理的消息不能删除。',
      );
    }
    if (args[0]) {
      if (match.length !== 1)
        return reply('未找到唯一的本聊天收件记录，请使用 /tab inbox 查看短ID。');
      const item = match[0]!;
      return reply(
        `消息 ${item.id.slice(0, 8)} · ${item.state}\n${item.detail ?? '尚未开始处理，将在可用时恢复。'}\n\n原文：\n${item.message.text}\n\n中断记录不会自动重跑；请先核对 /tab history，再按需重新发送原文。`,
      );
    }
    return reply(
      rows.length
        ? `本聊天共 ${rows.length} 条未处理或中断记录，显示最近 20 条。核对后可用 /tab inbox dismiss <短ID> 清理中断记录。\n\n` +
            rows
              .slice(-20)
              .map(
                (item) =>
                  `${item.id.slice(0, 8)} · ${item.state} · ${item.message.text.replace(/\s+/g, ' ').slice(0, 80)}\n/tab inbox ${item.id.slice(0, 8)}`,
              )
              .join('\n\n')
        : '没有未处理或中断的收件记录。',
    );
  }
  if (action === 'topics') {
    if (current?.taskId) return reply(ctx.tasks.describeBranch(current.id));
    if (message.route.platform !== 'lark' || message.direct === true)
      throw new Error('话题总控用于飞书群的普通会话，不代替任务树');
    const option = args[0] ?? 'status';
    if (args.length > 1 || !['status', 'resume'].includes(option))
      throw new Error('用法：/tab topics [status|resume]；主会话与话题默认关联，无需开关');
    const parent =
      current && isTopicCoordinator(current)
        ? current
        : ctx.store.current({ ...message.route, thread: '' });
    if (!parent) return reply('此群尚无主会话；新建话题时会自动建立关联。', []);
    if (option === 'resume') ctx.topics.resume(parent);
    return reply(ctx.topics.describe(ctx.store.get(parent.id)!), [
      { label: '刷新话题', command: '/tab topics' },
      ...(parent.topicReportsPaused
        ? [{ label: '继续处理摘要', command: '/tab topics resume', mutation: true }]
        : []),
    ]);
  }
  if (action === 'menu') {
    if (
      args.length > 1 ||
      (args[0] &&
        !Object.hasOwn(managementMenuPages, args[0]) &&
        !['rename', 'terminal', 'initialize'].includes(args[0]))
    )
      throw new Error(
        '用法：/tab menu [more|records|tools|advanced|delivery|maintenance|controls|rename|terminal|initialize]',
      );
    if (args[0] === 'initialize') {
      if (!current) throw Error('暂无待初始化会话');
      ctx.controls.show(current.id);
      return;
    }
    if (args[0] === 'rename') {
      if (!current) throw Error('暂无可改名的会话。');
      return ctx.sendManagement(
        message,
        message.route.platform === 'lark'
          ? '修改当前任务和会话的标题。保存后可用新标题搜索和接管任务。'
          : `当前名称：${sessionName(current)}\n请发送 /tab rename <新名称>。`,
        current.id,
        'rename',
        message.route.platform === 'lark'
          ? [
              {
                label: '保存名称',
                command: '/tab rename',
                mutation: true,
              },
              { label: '取消并返回', command: '/tab menu' },
            ]
          : [],
      );
    }
    if (args[0] === 'terminal')
      return reply(
        '将本会话交给原生终端，或退出终端后交回机器人。',
        current
          ? [
              {
                label: current.status === 'detached' ? '交回机器人' : '交给终端',
                command: current.status === 'detached' ? '/tab attach' : '/tab detach',
                mutation: true,
              },
            ]
          : [],
      );
    let buttons = args[0]
      ? [...managementMenuPages[args[0]]!]
      : sessionHomeButtons(
          current,
          message.route.platform === 'lark',
          ctx.interactions().filter((r) => r.sessionId === current?.id).length,
        );
    if (!args[0] && message.route.platform === 'lark')
      buttons.push({ label: '我的任务与接续', command: '/tab work', group: 'secondary' });
    if (args[0] === 'research' && message.route.platform === 'lark' && message.direct !== true)
      buttons.unshift({ label: '话题与成果', command: '/tab topics' });
    if (args[0] === 'more' && current)
      buttons = [
        {
          label: current.status === 'closed' ? '恢复会话' : '关闭会话',
          command: current.status === 'closed' ? '/tab open' : '/tab close',
          mutation: true,
        },
        ...buttons,
      ];
    if (!args[0] && current) {
      const maintenance = ctx.maintenanceInfo(current.id);
      buttons = buttons.map((b) =>
        b.command === '/tab compact' &&
        (!maintenance.canCompact || !maintenance.hasNativeHistory || maintenance.busy)
          ? {
              ...b,
              disabledReason: !maintenance.canCompact
                ? '当前 Agent 未接入原生压缩。'
                : !maintenance.hasNativeHistory
                  ? '尚无原生历史可压缩。'
                  : '当前执行结束或交回原生终端后才能压缩。',
            }
          : b,
      );
      if (current.pendingInitialTask !== undefined && !current.nativeId)
        buttons.unshift({ label: '初始化设置', command: '/tab menu initialize' });
    }
    if (args[0] === 'advanced') {
      if (message.route.platform === 'lark')
        buttons = [
          ...(current
            ? [
                {
                  label: current.status === 'closed' ? '恢复会话' : '关闭会话',
                  command: current.status === 'closed' ? '/tab open' : '/tab close',
                  mutation: true,
                },
              ]
            : []),
          { label: '持续任务管理', command: '/tab loops' },
          { label: '最近对话', command: '/tab history' },
          { label: '附件管理', command: '/tab files' },
          { label: '修改名称', command: '/tab menu rename' },
          { label: '附加指令', command: '/tab instructions' },
          { label: '原生终端交接', command: '/tab menu terminal' },
          { label: 'Agent 接力与阶段', command: '/tab relay' },
        ];
      else buttons.unshift({ label: '记录与附件', command: '/tab menu records' });
    }
    if (
      args[0] === 'delivery' &&
      !current?.taskId &&
      (message.route.platform !== 'lark' || message.direct)
    )
      buttons = buttons.filter((b) => b.command !== '/tab topics');
    buttons = buttons.filter(
      (b) => b.command !== '/tab todos' || (!!current && ctx.agentPlansSupported(current.id)),
    );
    const showGroupMode =
      message.route.platform === 'lark' && !!message.groupMessage && message.direct !== true;
    if (showGroupMode && (!args[0] || args[0] === 'advanced' || args[0] === 'more'))
      buttons.push({
        label: ctx.groupMode(message) === 'auto' ? '群聊免 @：已开启' : '群聊免 @：未开启',
        command: '/tab group-mode',
        group: 'secondary',
      });
    return ctx.sendManagement(
      message,
      (current
        ? args[0]
          ? args[0] === 'delivery'
            ? '本任务交付报告：记录当前任务的成果、规格、验证和遗留事项，供下游接续。\n可复用经验：从报告中提炼适用条件、做法和注意事项，附带来源；可参考本聊天授权范围内其他会话已形成的经验。'
            : '以下操作仅管理当前会话。'
          : '常用操作；重置需再次确认。'
        : '当前聊天尚无会话，查询菜单不会创建会话。') +
        (showGroupMode && !args[0]
          ? `\n本群消息：${groupModeNames[ctx.groupMode(message)]}。群聊设置对主会话与子话题共同生效。${ctx.groupMode(message) !== 'mention' ? '接收普通消息需群消息权限已发布生效。' : ''}`
          : ''),
      current?.id,
      args[0] ? `menu:${args[0]}` : 'menu',
      buttons,
    );
  }
  if (action === 'admin') {
    const adminReply = (text: string, buttons: ManagementButton[] = adminMenuButtons) =>
      ctx.sendManagement(message, text, undefined, args.length ? 'admin:page' : 'admin', buttons);
    if (!args.length)
      return adminReply(
        '选择一个目标会话后查看详情、停止任务或结束／恢复。\n只显示当前身份有权访问的会话；不会更改当前聊天的会话设置。',
      );
    if (args[0] === 'select') {
      const mode = args[1] ?? 'status',
        page = Number(args[2] ?? 1),
        size = 2;
      if (args.length > 3 || !['status', 'stop', 'lifecycle', 'records'].includes(mode))
        throw new Error('用法：/tab admin select status|stop|lifecycle|records [页码]');
      const sessions = ctx.visibleSessions(message),
        pages = Math.max(1, Math.ceil(sessions.length / size));
      if (!Number.isSafeInteger(page) || page < 1 || page > pages)
        throw new Error('目标列表页码无效，从 1 开始。');
      const visible = sessions.slice((page - 1) * size, page * size),
        operation = mode === 'stop' ? 'stop-panel' : mode;
      const buttons: ManagementButton[] = visible.map((s) => ({
        label: `选择 ${sessionName(s).slice(0, 16)}`,
        command: `/tab manage ${s.id} ${operation}`,
      }));
      if (page < pages)
        buttons.push({ label: '下一页', command: `/tab admin select ${mode} ${page + 1}` });
      if (page > 1)
        buttons.push({ label: '上一页', command: `/tab admin select ${mode} ${page - 1}` });
      return adminReply(
        `先选择目标，不会立即执行操作。\n第 ${page}/${pages} 页\n\n${visible.map((s) => `${sessionName(s)} · ${s.status}\nID：${s.id}`).join('\n\n') || '暂无可访问会话。'}`,
        buttons,
      );
    }
    if (args.length !== 1) throw new Error('用法：/tab admin [more|system|create]');
    if (Object.hasOwn(adminMenuPages, args[0]!))
      return adminReply(
        '会话管理中心：以下操作管理其他会话、任务或系统设置。',
        adminMenuPages[args[0]!]!,
      );
    if (args[0] === 'create')
      return adminReply('新建独立会话，或发送 /tab task <目标> 创建主任务；不会重置当前会话。', [
        { label: '新建 TRAE CLI', command: '/tab new traecli', mutation: true },
        { label: '新建 Antigravity CLI', command: '/tab new agy', mutation: true },
        { label: '新建 Codex', command: '/tab new codex', mutation: true },
        { label: '新建 Claude', command: '/tab new claude', mutation: true },
        { label: '新建 OpenCode', command: '/tab new opencode', mutation: true },
        { label: '新建 Pi', command: '/tab new pi', mutation: true },
        { label: '新建主任务', command: '/tab admin task' },
      ]);
    if (args[0] === 'task')
      return adminReply('请发送 /tab task <任务目标>；系统将创建独立主任务并拆分子任务。', []);
    throw new Error('用法：/tab admin [more|system|create]');
  }
  if (action === 'help')
    return reply(
      ctx.canAdmin(message)
        ? HELP
        : HELP.split('\n')
            .filter((line) => !adminOnlyAction(/^\/tab\s+(\S+)/.exec(line)?.[1] ?? ''))
            .join('\n'),
    );
  if (action === 'task')
    return ctx.taskFromMessage(message, message.text.replace(/^\/tab\s+task\s*/, '').trim());
  if (action === 'tasks') {
    const own = current && ctx.tasks.forSession(current.id);
    if (own)
      return ctx.sendManagement(
        message,
        ctx.tasks.describe(own),
        undefined,
        'tasks',
        [
          { label: '刷新任务', command: `/tab task-status ${own.id}` },
          { label: '暂停任务', command: `/tab task-pause ${own.id}`, mutation: true },
          { label: '继续任务', command: `/tab task-resume ${own.id}`, mutation: true },
          { label: '取消任务', command: `/tab task-cancel ${own.id}`, mutation: true },
        ],
        own.sessionId,
      );
    const roots = ctx.store
      .taskRecords()
      .filter((t) => !t.parentId && sameChat(t.route, message.route));
    return reply(
      roots.map((t) => ctx.tasks.describe(t)).join('\n\n') ||
        '暂无任务树；用 /tab task 任务目标 创建。',
    );
  }
  if (action === 'task-accept') {
    const [id, revision] = args;
    if (args.length !== 2 || !id || !revision || !/^[1-9]\d*$/.test(revision))
      throw Error('请先用 /tab tasks 核对交付，发送 /tab task-accept <主任务ID> <交付版本>。');
    const target = chatTask(ctx, message, id);
    if (
      !sameChat(target.route, message.route) ||
      !target.sessionId ||
      ctx.store.current(target.route)?.id !== target.sessionId
    )
      throw Error('任务所属聊天、用户或绑定已变化。');
    const accepted = ctx.tasks.acceptRoot(target.id, Number(revision), 'chat');
    return reply(`已验收「${accepted.title}」第 ${accepted.revision} 版，已归入历史。`);
  }
  if (['task-status', 'task-cancel', 'task-pause', 'task-resume', 'task-to'].includes(action)) {
    const task = chatTask(ctx, message, args[0]);
    const taskReply = (text: string) =>
      ctx.sendManagement(message, text, undefined, action, undefined, task.sessionId);
    if (action === 'task-status') return taskReply(ctx.tasks.describe(task));
    if (action === 'task-to') {
      const text = /^\/tab\s+task-to\s+\S+\s+([\s\S]+)$/.exec(message.text)?.[1];
      if (!text || !task.sessionId) throw new Error('用法：/tab task-to <任务短ID> 内容');
      const target = ctx.store.get(task.sessionId)!;
      if (/^\/tab(?:\s|$)/.test(text))
        return ctx.handleMessage({ ...message, text, replyTo: undefined, route: target.route });
      ctx.submit(target.id, text, message.id);
      ctx.continuity.record(target.id, message.route.platform, '定向补充了要求');
      return taskReply(`已发送给任务「${task.title}」`);
    }
    if (action === 'task-cancel') ctx.tasks.cancel(task.id);
    if (action === 'task-pause') ctx.tasks.pause(task.id);
    if (action === 'task-resume') {
      const selfOnly = !!task.parentId && !args[0];
      ctx.tasks.resume(task.id, { selfOnly });
      const updated = ctx.store.taskRecord(task.id)!;
      return taskReply(
        updated.parentId ? ctx.tasks.describeSelf(updated) : ctx.tasks.describe(updated),
      );
    }
    return taskReply(ctx.tasks.describe(ctx.store.taskRecord(task.id)!));
  }
  if (action === 'workspace') {
    const value = /^\/tab\s+workspace(?:\s+([\s\S]*))?$/.exec(message.text)?.[1]?.trim();
    if (!value)
      return reply(
        `【tab-ai 系统 · 工作目录】\n${current?.workspace || '尚未创建当前会话'}\n切换目录：/tab workspace <目录或别名>（带空格的路径可使用引号）`,
      );
    const path =
      value.length >= 2 &&
      [
        ['"', '"'],
        ["'", "'"],
        ['“', '”'],
      ].some(([left, right]) => value.startsWith(left!) && value.endsWith(right!))
        ? value.slice(1, -1)
        : value;
    return ctx.switchWorkspace(message, path);
  }
  if (action === 'group-mode') {
    if (args.length > 1) throw new Error('用法：/tab group-mode [mention|context|auto]');
    return ctx.groupManagement(
      message,
      {
        intent: args[0] ? 'group_mode.set' : 'group_mode.get',
        parameters: {
          mode: args[0]
            ? groupModeInput.parse({ chatId: message.route.conversation, mode: args[0] }).mode
            : null,
        },
      },
      'slash',
      current,
    );
  }
  if (action === 'bot-role') {
    if (!ctx.isManager(message))
      throw new Error('只有 Manager BOT 的已授权用户可以修改 BOT 角色。');
    if (args.length !== 2 || !['manager', 'scoped'].includes(args[1]!))
      throw new Error('用法：/tab bot-role <BOT_ID> manager|scoped');
    const target = ctx.setBotRole(args[0]!, args[1] === 'manager');
    if (current)
      ctx.store.event(
        current.id,
        'system',
        `BOT 角色修改：${target.id} → ${args[1]}；操作人 ${message.route.account} / ${message.route.sender}`,
      );
    return reply(
      `【tab-ai 系统 · BOT 权限】\n${target.displayName || target.id}\nID：${target.id}\n角色：${target.manager ? 'manager（全局管理）' : 'scoped（普通，仅自身上下文）'}\n已保存并立即生效。${target.manager ? '该 BOT 的所有已授权用户均可管理全局会话和 BOT 角色。' : ''}`,
    );
  }
  if (action === 'bots') {
    const bots = ctx.config.channels.filter(
      (c) =>
        ctx.isManager(message) ||
        (c.id === message.route.account && c.type === message.route.platform),
    );
    return reply(
      (ctx.isManager(message) ? '本实例 BOT 列表' : '当前 BOT（普通角色仅可查看自身）') +
        '\n' +
        bots
          .map(
            (c) =>
              `${c.displayName || c.id}\nID：${c.id} · ${c.type} · ${c.manager ? 'manager（全局管理）' : 'scoped（普通）'}`,
          )
          .join('\n\n'),
    );
  }
  if (action === 'status')
    return reply(
      `${currentSessionStatus(current, message.route)}${
        current
          ? '\n' +
            ctx
              .interactions()
              .filter((r) => r.sessionId === current.id)
              .map((r) => `${r.id} · ${r.title}`)
              .join('\n')
          : ''
      }`,
    );
  if (action === 'sessions')
    return reply(sessionSummary(ctx.store.list(), message.route, ctx.isManager(message)));
  if (action === 'manage') {
    const target = ctx
      .visibleSessions(message)
      .filter((s) => /^[a-f0-9-]{6,36}$/.test(args[0] ?? '') && s.id.startsWith(args[0]!));
    if (target.length !== 1) throw new Error('会话不存在、ID 不唯一或无权访问。');
    const session = target[0]!;
    const operation = args[1] ?? 'status';
    const buttons: ManagementButton[] = [
      { label: '目标详情', command: `/tab manage ${session.id} status` },
      ...(ctx.active(session.id)
        ? [{ label: '停止目标任务', command: `/tab manage ${session.id} stop`, mutation: true }]
        : []),
      {
        label: session.status === 'closed' ? '恢复目标会话' : '结束目标会话',
        command: `/tab manage ${session.id} ${session.status === 'closed' ? 'open' : 'close'}`,
        mutation: true,
      },
      { label: '目标历史与工具', command: `/tab manage ${session.id} records` },
    ];
    const targetReply = (text: string, choices = buttons) =>
      ctx.sendManagement(message, text, undefined, 'manage', choices, session.id);
    if (['status', 'stop-panel', 'lifecycle'].includes(operation))
      return targetReply(currentSessionStatus(session, session.route));
    if (operation === 'records')
      return targetReply('查看所选目标会话的对话与工具执行记录。', [
        { label: '目标历史', command: `/tab manage ${session.id} history` },
        { label: '目标工具记录', command: `/tab manage ${session.id} tools` },
        { label: '返回目标详情', command: `/tab manage ${session.id} status` },
      ]);
    if (operation === 'history')
      return targetReply(
        ctx.store
          .events(session.id, 1000)
          .filter((e) => ['user', 'response'].includes(e.type))
          .slice(-6)
          .map((e) => `${e.type === 'user' ? '用户' : 'Agent'}：${e.text.slice(0, 2000)}`)
          .join('\n\n') || '暂无对话记录。',
      );
    if (operation === 'tools')
      return targetReply(
        toolsText(
          ctx.store,
          session.id,
          args[2],
          message.route.platform === 'lark' && message.direct === false,
        ),
      );
    if (operation === 'close') ctx.closeSession(session.id);
    else if (operation === 'open') ctx.openSession(session.id);
    else if (operation === 'stop') ctx.stop(session.id);
    else throw new Error('用法：/tab manage <ID> status|history|tools|close|open|stop');
    ctx.store.event(
      session.id,
      'system',
      `BOT 管理操作 ${operation}，来源 ${message.route.account} / ${message.route.sender}`,
    );
    const updated = ctx.store.get(session.id)!;
    return targetReply(`已提交 ${operation}：${sessionName(updated)} · ${updated.id}`, [
      { label: '刷新目标详情', command: `/tab manage ${session.id} status` },
      { label: '会话列表', command: '/tab list' },
    ]);
  }
  if (action === 'main') {
    const main = ctx.store.current({ ...message.route, thread: '' });
    if (!main)
      return reply(
        '本聊天中你尚未创建主会话。可回到主对话发送普通消息开始；本次查询不会新建会话。',
      );
    return ctx.sendManagement(
      virtualSessions(message.route) ? { ...message, route: main.route } : message,
      `主会话 · ${main.agent} · ${main.status}\n工作区：${main.workspace}\n${sessionIdentity(main)}`,
      virtualSessions(message.route) ? main.id : current?.id,
      'status',
    );
  }
  if (action === 'new' || action === 'topic' || action === 'init') {
    const options = creationOptions(message.text);
    const agent = agentKind(
      options.args[0] ??
        (action === 'init' ? ctx.config.defaultAgent : ctx.childAgentDefault(message)),
    );
    const alias =
      options.args[1] ??
      (action === 'init' ? ctx.workspaceDefault(message) : ctx.childWorkspaceDefault(message));
    const instructions = options.instructions ?? ctx.config.defaultInstructions;
    if (action === 'init') {
      if (message.route.thread) throw new Error('请在主对话中使用 /tab init。');
      if (current)
        throw new Error(
          '主会话已存在；附加指令在首次任务开始后固定。可用 /tab new 创建独立会话，原主会话保持不变。',
        );
      const workspace = sessionWorkspace(alias, ctx.config.workspaces);
      const created = ctx.createSession(message, agent, workspace, instructions);
      ctx.controls.refresh(created.id);
      return ctx.sendManagement(
        message,
        `主会话已初始化，等待第一条任务。\n${sessionIdentity(created)}`,
        created.id,
        'init',
      );
    }
    await ctx.newSession(message, agent, alias, current, undefined, instructions);
    return;
  }
  if (action === 'to' && virtualSessions(message.route)) {
    const match = /^\/tab\s+to\s+(\S+)[ \t\r\n]([\s\S]+)$/.exec(message.text);
    if (!match) throw new Error('用法：/tab to <会话短ID或main> 内容');
    let target =
      match[1] === 'main'
        ? ctx.store.current({ ...message.route, thread: '' })
        : findChatSession(ctx.store.list(), message.route, match[1]!);
    if (!target && match[1] === 'main')
      target = ctx.createSession(
        { ...message, route: { ...message.route, thread: '' } },
        ctx.config.defaultAgent,
        sessionWorkspace(ctx.workspaceDefault(message), ctx.config.workspaces),
        ctx.config.defaultInstructions,
      );
    if (!target) throw new Error('会话不存在、ID 不唯一或不属于当前用户与聊天。');
    return ctx.handleMessage({
      ...message,
      text: match[2]!,
      route: target.route,
      unresolvedQuote: false,
    });
  }
  if (action === 'list') {
    const sessions = ctx.visibleSessions(message),
      size = message.route.platform === 'wecom' ? 2 : 6;
    const page = Number(args[0] ?? 1);
    if (
      args.length > 1 ||
      !Number.isSafeInteger(page) ||
      page < 1 ||
      page > Math.max(1, Math.ceil(sessions.length / size))
    )
      throw new Error('用法：/tab list [页码]，从 1 开始。');
    const visible = sessions.slice((page - 1) * size, page * size),
      buttons = visible.map((s) => ({
        label: `查看 ${sessionName(s).slice(0, 16)}`,
        command: `/tab manage ${s.id} status`,
      }));
    if (page * size < sessions.length)
      buttons.push({ label: '下一页', command: `/tab list ${page + 1}` });
    if (page > 1) buttons.push({ label: '上一页', command: `/tab list ${page - 1}` });
    const text =
      visible
        .map(
          (s) =>
            (ctx.isManager(message) ? `[${s.route.platform} / ${s.route.account}]\n` : '') +
            sessionListEntry(s, ctx.store.task(s.id)),
        )
        .join('\n\n') || '暂无会话。';
    return reply(
      `第 ${page}/${Math.max(1, Math.ceil(sessions.length / size))} 页 · 共 ${sessions.length} 个会话\n\n${text}`,
      buttons,
    );
  }
  if (action === 'use' && virtualSessions(message.route)) {
    const target =
      args[0] === 'main'
        ? ctx.store.current({ ...message.route, thread: '' })
        : findChatSession(ctx.store.list(), message.route, args[0] ?? '');
    if (!target) throw new Error('会话不存在、ID 不唯一或不属于当前用户与聊天。');
    return ctx.sendManagement(
      { ...message, route: target.route },
      `会话入口 · ${target.status}\n${sessionIdentity(target)}\n${message.route.platform === 'wechat' ? '引用本条消息继续，或' : '使用'} /tab to ${target.id.slice(0, 8)} 内容。直接发文字仍进入主会话；已关闭会话可用 /tab to ${target.id.slice(0, 8)} /tab open 恢复。`,
      target.id,
      'status',
    );
  }
  if (action === 'use') {
    const target = ctx.store.get(args[0] ?? '');
    if (!target || target.routeKey !== routeKey(message.route))
      throw new Error('会话不存在或不属于当前用户与话题。');
    if (current && ctx.active(current.id)) throw new Error('当前会话仍在运行。');
    ctx.store.bind(target);
    ctx.controls.refresh(target.id);
    if (current) ctx.controls.refresh(current.id);
    return reply(`已切换到 ${target.id}`);
  }
  if (!current) throw new Error('暂无会话。发送普通文本或 /tab new 开始。');
  if (action === 'relay') {
    const operation = args[0];
    if (operation === 'prepare') {
      const target = agentKindSchema.parse(args[1]);
      const continueTask = args[2] === 'continue';
      const settingsText = args.slice(continueTask ? 3 : 2).join(' ');
      const options = settingsText ? JSON.parse(settingsText) : undefined;
      await ctx.relay.prepare(current.id, {
        ...(options
          ? 'approvalPolicy' in options || 'settings' in options || 'instructions' in options
            ? options
            : { settings: options }
          : {}),
        agent: target,
        key: message.id,
        continueTask,
      });
    } else if (operation === 'confirm') {
      await ctx.relay.confirm(current.id, args[1] ?? '', args[2] === 'accept-facts');
    } else if (operation === 'cancel') ctx.relay.cancel(current.id, args[1] ?? '');
    else if (
      operation === 'resume-queue' ||
      operation === 'retry-queue' ||
      operation === 'dismiss-queue'
    )
      ctx.relay.resolveQueue(
        current.id,
        args[1] ?? '',
        operation === 'resume-queue' ? 'resume' : operation === 'retry-queue' ? 'retry' : 'dismiss',
      );
    else if (operation === 'retry-input' || operation === 'acknowledge-input')
      ctx.relay.resolveInput(
        current.id,
        args[1] ?? '',
        operation === 'retry-input' ? 'retry' : 'acknowledge',
      );
    else if (operation === 'choose') {
      const page = Math.max(0, Number(args[1]) || 0),
        catalog = ctx.agentCatalog(),
        items = catalog.slice(page * 3, page * 3 + 3);
      return ctx.sendManagement(
        message,
        '选择下一位 Agent。每次接力新建原生上下文，保留任务、Session、目录及聊天入口；默认交接后等待输入。模型可在网页预览中选择，或用 /tab relay prepare <agent> [continue] {"model":"模型ID"} 指定。',
        current.id,
        'relay',
        [
          ...items.map((a) => ({
            label: a.name,
            command: `/tab relay prepare ${a.id}`,
            mutation: true,
          })),
          {
            label: page === 0 ? '更多 Agent' : '上一页',
            command: `/tab relay choose ${page === 0 ? 1 : 0}`,
          },
        ],
      );
    } else if (operation === 'retry-report') {
      const stageId = args[1];
      if (!stageId) throw Error('请指定接力阶段 ID');
      ctx.relay.retryReport(current.id, stageId);
      return ctx.sendManagement(message, '已重新排队生成交接报告，请稍后刷新查看。', current.id);
    } else if (operation)
      throw Error(
        '用法：/tab relay [choose|prepare <agent> [continue]|confirm <阶段ID> [accept-facts]|retry-report <阶段ID>|cancel <阶段ID>]',
      );
    const view = ctx.relay.view(current.id),
      preparing = view.stages.find((s) => s.state === 'preparing'),
      active = view.stages.find((s) => s.id === view.currentStageId),
      buttons: ManagementButton[] = [];
    let text = `本任务执行阶段：${view.stages.map((s) => `${s.ordinal}. ${s.agent} · ${s.state} · ${s.id.slice(0, 8)}`).join('\n')}\n\n当前阶段：${active?.ordinal ?? '未登记'} · ${active?.agent ?? current.agent}\n接力输入：${active?.transition?.phase ?? '初始阶段'}\n每次接力使用新上下文，任务与逻辑会话保持不变。`;
    if (active?.transition?.error) text += `\n${active.transition.error}`;
    if (active?.transition?.inputReceipt)
      text += `\n交接输入受理依据：${active.transition.inputReceipt.evidence}。`;
    else if (active?.transition?.phase === 'submitted')
      text += '\n此历史提交记录没有原生受理回执，不能仅据状态确认收到。';
    if (active?.transition?.reportRead)
      text += `\n报告全文已由框架提供：v${active.transition.reportRead.version} · 运行 ${active.transition.reportRead.runId}；不代表模型已正确理解。`;
    for (const s of view.stages.filter((s) => s.transition?.queue.length))
      text += `\n接力队列 ${s.id}：${s.transition!.queue.length} 条。恢复未执行消息：/tab relay resume-queue ${s.id}；核对后重试未知消息：/tab relay retry-queue ${s.id}；清理：/tab relay dismiss-queue ${s.id}`;
    if (preparing) {
      const report = preparing.report;
      text += `\n\n目标：${preparing.agent} · ${preparing.transition!.continueTask ? '接力并继续' : '接力后等待输入'}\n目标审批：${preparing.approval.label}。${preparing.approval.description} 旧阶段授权不继承。\n报告：${report?.state ?? '准备中'}${report ? ` · v${report.version}` : ''}\n${report?.body?.summary ?? ''}${report?.warning ? `\n资料限制：${report.warning}` : ''}${preparing.stale ? '\n预览已过期，请取消后重新准备。' : ''}`;
      if (report?.state === 'ready' && !preparing.stale)
        buttons.push({
          label: report.quality === 'generated' ? '确认接力' : '接受事实版报告并接力',
          command: `/tab relay confirm ${preparing.id}${report.quality === 'generated' ? '' : ' accept-facts'}`,
          mutation: true,
        });
      if (
        report &&
        (report.state === 'failed' || (report.state === 'ready' && report.quality !== 'generated'))
      )
        buttons.push({
          label: '重新生成总结',
          command: `/tab relay retry-report ${preparing.id}`,
          mutation: true,
        });
      if (report) buttons.push({ label: '查看完整任务报告', command: `/tab report ${report.id}` });
      buttons.push({
        label: '取消本次接力',
        command: `/tab relay cancel ${preparing.id}`,
        mutation: true,
      });
    } else if (active?.transition?.phase === 'unconfirmed') {
      text += '\n请先核对原生历史。重新提交可能重复提供资料；确认已收到则不重发。';
      buttons.push(
        {
          label: '已核对：允许重新提交',
          command: `/tab relay retry-input ${active.id}`,
          mutation: true,
        },
        {
          label: '已核对：Agent 已收到',
          command: `/tab relay acknowledge-input ${active.id}`,
          mutation: true,
        },
      );
    } else buttons.push({ label: '交接给其他 Agent', command: '/tab relay choose' });
    buttons.push({ label: '刷新接力状态', command: '/tab relay' });
    return ctx.sendManagement(message, text, current.id, 'relay', buttons);
  }
  if (action === 'reset') {
    if (args.length && (args.length !== 3 || args[0] !== 'confirm'))
      throw new Error('请发送 /tab reset，查看说明并确认重置。');
    if (args.length && (args[1] !== current.id || args[2] !== managementRevision(current)))
      throw new Error('会话状态已变化，未重置。请重新发送 /tab reset。');
    if (
      ctx.active(current.id) ||
      ctx.downloading(current.id) ||
      ctx.receiving(current.routeKey) ||
      current.operation ||
      ['running', 'waiting', 'detached'].includes(current.status)
    )
      throw new Error('请先停止当前任务，等待消息处理或附件下载完成，并从原生终端交回后再重置。');
    const reset = ctx.resetInfo(current.id);
    if (!reset.canReset) throw Error(reset.reason);
    if (!args.length)
      return reply(
        (current.taskId
          ? '重置本任务的原生上下文；保留任务、Session ID、父子关系和框架历史，不自动重跑。\n'
          : '重置会话将在原聊天创建新的 Agent 上下文，不继承旧 Agent 对话、待执行任务或附件。\n') +
          '\n保留当前 Agent、工作目录、模型设置及附加指令，以及框架历史；任务节点保留任务及 Session ID，普通会话保留关闭的旧记录。\n\n压缩会话会保留同一原生会话并总结较早内容；如果希望继续原来的任务，请选择压缩。',
        [
          {
            label: '确认重置',
            command: `/tab reset confirm ${current.id} ${managementRevision(current)}`,
            mutation: true,
          },
          { label: '改为压缩', command: '/tab compact' },
          { label: '返回菜单', command: '/tab menu' },
        ],
      );
    const fresh = await ctx.resetSession(current.id, managementRevision(current));
    return ctx.sendManagement(
      message,
      `会话已重置，下一条消息使用新的 Agent 上下文。\n工作目录：${fresh.workspace}\n旧会话：${current.id}\n框架历史已保留；任务节点重置保留 Session ID，普通会话重置保留旧会话记录。未调用模型，也未重跑旧任务。`,
      fresh.id,
      'reset',
      commonSessionButtons(fresh),
    );
  }
  if (action === 'compact') {
    if (args.length > 1 || (args[0] && args[0] !== 'start'))
      throw new Error('用法：/tab compact [start]');
    if (args[0] === 'start') {
      ctx.startCompaction(current.id, message);
      return;
    }
    const info = ctx.maintenanceInfo(current.id),
      can =
        info.canCompact &&
        info.hasNativeHistory &&
        !info.busy &&
        !['running', 'waiting', 'detached'].includes(current.status);
    return reply(
      `原生会话压缩\nAgent：${current.agent}\n${compactionText(info.lastCompaction)}\n\n${info.operation === 'compact' ? '当前正在压缩。' : !info.canCompact ? '当前后端未接入原生压缩。' : !info.hasNativeHistory ? '尚无原生历史可压缩。' : can ? '可在空闲状态下执行。' : '请先结束当前任务或审批，并交回原生终端。'}\n\n压缩将较早内容总结后继续使用同一原生会话，部分细节可能省略；不会清空会话或删除框架聊天记录。压缩由原生 Agent 调用模型完成。`,
      [
        ...(can ? [{ label: '开始压缩', command: '/tab compact start', mutation: true }] : []),
        ...(info.operation === 'compact'
          ? [{ label: '停止压缩', command: '/tab stop', mutation: true }]
          : []),
        { label: '刷新状态', command: '/tab compact' },
        { label: '管理菜单', command: '/tab menu' },
      ],
    );
  }
  if (action === 'loops') {
    if (args[0] === 'stop') {
      if (args.length !== 2)
        throw new Error('请先 /tab loops 查看类型和 ID，再 /tab loops stop <ID>。');
      await ctx.stopLoop(current.id, args[1]!);
      return reply(
        '已确认停止所选自动调度 / 原生目标；当前轮如属于该持续目标，也已等待中断结束。会话与历史保留。其他来源的循环未作修改。',
        [
          { label: '刷新循环列表', command: '/tab loops' },
          { label: '查看状态', command: '/tab status' },
        ],
      );
    }
    if (args.length) throw new Error('用法：/tab loops [stop <ID>]');
    const info = await ctx.loopInfo(current.id);
    return reply(
      `${info.entries.length ? info.entries.map((e) => `${e.label}\n状态：${({ active: '运行中', paused: '已暂停', blocked: '受阻', usageLimited: '已达用量限制', budgetLimited: '已达预算限制', running: '执行中', queued: '排队中', waiting: '等待继续', review: '等待验收' } as Record<string, string>)[e.status] ?? e.status}\n${e.detail.slice(0, 500)}\nID：${e.id}`).join('\n\n') : '未发现已接通、尚未结束的自动继续项。'}\n\n${!info.nativeSupported ? '此后端尚未接入原生 loop 枚举 / 取消；请在原生终端管理。\n' : ''}${info.nativeError ? info.nativeError + '\n' : ''}${info.note}`,
      info.entries
        .map((e) => ({
          label: e.id.startsWith('task:') ? '停止任务树循环' : '停止原生 goal',
          command: `/tab loops stop ${e.id}`,
          mutation: true,
        }))
        .concat([
          { label: '刷新循环列表', command: '/tab loops', mutation: false },
          { label: '管理菜单', command: '/tab menu', mutation: false },
        ]),
    );
  }
  if (action === 'files') {
    if (args[0] === 'download') {
      if ((await ctx.requestAttachments(current, message, args[1])) === undefined) return;
      return reply('所选附件已准备好；下一条任务可读取文件。');
    }
    if (args[0] === 'sync') {
      const channel = ctx.channels.get(message.route.account);
      if (!channel?.recentAttachments) throw new Error('当前渠道暂不支持补取历史附件。');
      const messages = await channel.recentAttachments(current);
      const seen = new Set(sessionAttachments(ctx.store, current.id).map((e) => e.messageId));
      let count = 0;
      for (const item of messages) {
        const existing = seen.has(item.id);
        await ctx.receiveAttachments(ctx.store.get(current.id)!, item, !existing);
        if (!existing) count++;
        seen.add(item.id);
      }
      return reply(
        `已检查最近 100 条消息，登记 ${count} 条附件消息；未下载文件。请用 /tab files 查看，/tab files download <序号> 下载。`,
      );
    }
    return reply(attachmentList(sessionAttachments(ctx.store, current.id)));
  }
  if (action === 'begin') {
    if (ctx.store.card(current.id)?.draftSettings)
      throw new Error('请先保存或取消待保存的模型设置。');
    ctx.startInitial(current.id);
    return;
  }
  if (action === 'rename') {
    ctx.renameSessionTask(current, message.text.replace(/^\/tab\s+rename(?:\s+|$)/, ''));
    let topicNote = '';
    const channel = ctx.channels.get(current.route.account);
    if (current.ownedTopicRoot && channel?.renameTopic) {
      try {
        await channel.renameTopic(current, sessionName(current));
        topicNote = '\n话题入口标题已同步更新。';
      } catch {
        topicNote = '\n会话名称已保存，但话题入口更新失败或结果未知；可稍后重新发送改名命令。';
      }
    } else if (current.route.platform === 'lark' && current.route.thread)
      topicNote = '\n此旧话题使用原始用户消息作为入口，本次仅更新会话名称和管理卡片。';
    return reply(`会话已命名：${sessionName(current)}\nID：${current.id}${topicNote}`);
  }
  if (action === 'instructions')
    return reply(
      instructionsText({
        ...current,
        channelContext: ctx.channelContext(message, current.channelContext),
      }),
    );
  if (action === 'settings') {
    if (args[0] && !['choose', 'apply', 'page', 'refresh'].includes(args[0]))
      throw new Error('用法：/tab settings [refresh|page <页码>|choose <模型ID>]');
    const encode = (value: string) => encodeURIComponent(value),
      decode = (value: string | undefined) => {
        if (!value) throw new Error('缺少设置参数');
        return decodeURIComponent(value);
      };
    await ctx.settings.load(current.id, args[0] === 'refresh');
    const catalog = ctx.settings.snapshot(current.id);
    if (catalog.state !== 'ready')
      return reply(catalog.error ?? '模型能力尚未就绪，请稍后重试。', [
        { label: '重新读取模型', command: '/tab settings refresh' },
      ]);
    if (args[0] === 'apply') {
      if (args.length !== 4 || !/^\d+$/.test(args[3]!))
        throw new Error('模型设置参数无效，请重新打开 /tab settings。');
      const model = decode(args[1]),
        effort = args[2] === '-' ? undefined : decode(args[2]);
      const { queued } = ctx.settings.save(
        current.id,
        { model, ...(effort ? { effort } : {}) },
        Number(args[3]),
      );
      return reply(
        `模型设置${queued ? '已排队' : '已保存'}，下一轮生效。会话和原生上下文保持不变。\n模型：${model}\n思考深度：${effort ?? '原生默认'}`,
      );
    }
    if (args[0] === 'choose') {
      const model = catalog.models.find((m) => m.id === decode(args[1]));
      if (!model) throw new Error('模型已失效，请重新读取列表。');
      const revision = ctx.store.get(current.id)?.settingsRevision ?? 0;
      const blocked = current.status === 'detached';
      const choices = (model.efforts.length ? model.efforts : [{ id: '-', label: '原生默认' }]).map(
        (e) => ({
          label: `保存 · ${e.id === '-' ? '默认' : e.id}`,
          ...(blocked ? { disabledReason: '请等待退出原生终端，再修改设置。' } : {}),
          command: `/tab settings apply ${encode(model.id)} ${e.id === '-' ? '-' : encode(e.id)} ${revision}`,
          mutation: true,
        }),
      );
      return reply(
        `待选择的模型：${model.label}\nID：${model.id}\n选择思考深度后保存；尚未改变设置。\n${message.route.platform === 'lark' ? '' : choices.map((b, i) => `${i + 1}. ${b.label}\n${b.command}`).join('\n')}`,
        [
          ...choices,
          ...(message.route.platform === 'lark'
            ? [{ label: '取消并返回', command: '/tab menu' }]
            : []),
        ],
      );
    }
    const models = ctx.settings.snapshot(current.id);
    if (models.state !== 'ready') return reply(models.error ?? '读取失败，请重试。');
    const size = message.route.platform === 'wecom' ? 2 : 6,
      page = args[0] === 'page' ? Number(args[1]) - 1 : 0;
    if (!Number.isSafeInteger(page) || page < 0 || page * size >= models.models.length)
      throw new Error('模型列表页码无效，从 1 开始。');
    const selected = models.models.slice(page * size, page * size + size),
      buttons = selected.map((m) => ({
        label: m.label.slice(0, 24),
        command: `/tab settings choose ${encode(m.id)}`,
      }));
    if ((page + 1) * size < models.models.length)
      buttons.push({ label: '下一页', command: `/tab settings page ${page + 2}` });
    if (page > 0) buttons.push({ label: '上一页', command: `/tab settings page ${page}` });
    return reply(
      `当前模型：${current.settings?.model ?? '沿用原生默认'}\n当前思考：${current.settings?.effort ?? '沿用原生默认'}\n第 ${page + 1}/${Math.ceil(models.models.length / size)} 页。选择模型后再选择档位并保存。\n\n${message.route.platform === 'lark' ? '' : selected.map((m) => `${m.label}\n${m.id}\n/tab settings choose ${encode(m.id)}`).join('\n\n')}`,
      [
        ...buttons,
        ...(message.route.platform === 'lark'
          ? [{ label: '取消并返回', command: '/tab menu' }]
          : []),
      ],
    );
  }
  if (action === 'close') {
    if (current.status === 'closed')
      return reply('【tab-ai 系统通知】此会话已关闭，可发送 /tab open 恢复。');
    ctx.closeSession(current.id);
    if (message.managementOrigin)
      return ctx.sendManagement(
        message,
        '任务已归档，会话已关闭。历史与原生 ID 保留，验收状态不变。',
        current.id,
        'close',
        sessionHomeButtons(ctx.store.get(current.id), true),
      );
    return;
  }
  if (action === 'open') {
    ctx.openSession(current.id);
    return reply(
      ctx.tasks.forSession(current.id)?.state === 'paused'
        ? '已取消归档，会话已打开。任务仍暂停，可用 /tab task-resume 继续。'
        : '会话已打开，请继续发送消息。',
    );
  }
  if (action === 'history')
    return reply(
      ctx.store
        .events(current.id, 1000)
        .filter((e) => ['user', 'response'].includes(e.type))
        .slice(-6)
        .map((e) => `${e.type === 'user' ? '你' : 'Agent'}：${e.text.slice(0, 2000)}`)
        .join('\n\n') || '暂无对话记录。',
    );
  if (action === 'tools')
    return reply(
      toolsText(
        ctx.store,
        current.id,
        args[0],
        message.route.platform === 'lark' && (message.direct === false || !!message.groupMessage),
      ),
    );
  if (action === 'todos')
    return reply(
      ctx.agentPlansSupported(current.id)
        ? agentPlansText(ctx.store, current)
        : '当前 Agent 尚未提供待办能力；支持时会自动显示入口。',
      ctx.agentPlansSupported(current.id) ? [{ label: '刷新待办', command: '/tab todos' }] : [],
    );
  if (action === 'pending')
    return reply(
      ctx
        .interactions()
        .filter((r) => r.sessionId === current.id || ctx.tasks.isAncestor(current.id, r.sessionId))
        .map(interactionText)
        .join('\n\n') || '当前没有待回答的问题。',
    );
  if (action === 'inspect') {
    if (args.length !== 1) return reply('用法：/tab inspect <请求ID>', []);
    const pending = ctx.interactions();
    const sessionIds = [
      current.id,
      ...ctx.store
        .taskRecords()
        .flatMap((task) =>
          task.sessionId &&
          task.sessionId !== current.id &&
          ctx.tasks.isAncestor(current.id, task.sessionId)
            ? [task.sessionId]
            : [],
        ),
    ];
    for (const sessionId of sessionIds) {
      const record = inspectInteraction(ctx.store, sessionId, args[0]!, pending);
      if (record) return reply(interactionDetailsText(record), []);
    }
    return reply(
      '未找到此请求的记录，或请求不属于本会话及其子任务。请在原审批所在会话查询，并核对完整请求 ID。',
      [],
    );
  }
  if (action === 'stop') {
    ctx.stop(current.id);
    return reply('已请求中断。');
  }
  if (action === 'approval') return ctx.policies.command(message, current, args, reply);
  if (action === 'approve') {
    if (
      !args[0] ||
      !['allow', 'session', 'class', 'directory', 'deny', 'cancel'].includes(args[1] ?? '')
    )
      throw new Error(
        '用法: /tab approve <ID> allow|session|class <授权ID>|directory <授权ID>|deny|cancel',
      );
    const answer = approvalAnswer(args[1] as ApprovalAction);
    if ('allow' in answer && isTurnScope(answer.scope)) answer.offerId = args[2];
    ctx.interaction.answerFromSession(current.id, args[0], answer);
    return reply('已提交本次决定。');
  }
  if (action === 'answer') {
    if (!args[0]) throw new Error('缺少请求 ID');
    const payload = /^\/tab\s+answer\s+\S+\s+([\s\S]+)$/.exec(message.text)?.[1];
    if (!payload) throw new Error('缺少问题答案 JSON');
    if (['decline', 'cancel'].includes(payload.trim())) {
      ctx.interaction.answerFromSession(current.id, args[0], {
        answers: {},
        action: payload.trim() as 'decline' | 'cancel',
      });
      return reply('已提交本次决定。');
    }
    const answers: unknown = JSON.parse(payload);
    if (
      !answers ||
      typeof answers !== 'object' ||
      Array.isArray(answers) ||
      Object.values(answers).some((v) => !Array.isArray(v) || v.some((a) => typeof a !== 'string'))
    )
      throw new Error('答案格式: {"问题ID":["答案"]}');
    ctx.interaction.answerFromSession(current.id, args[0], {
      answers: answers as Record<string, string[]>,
    });
    return reply('已提交回答。');
  }
  if (action === 'report') {
    if (args[0] === 'send') {
      const summary = /^\/tab\s+report\s+send\s+([\s\S]+)$/.exec(message.text.trim())?.[1]?.trim();
      return reply(ctx.sendParentReport(current, summary));
    }
    if (args.length === 2 && args[1] === 'document') {
      const document = ctx.reports.document(current.id, args[0]!),
        channel = ctx.channels.get(message.route.account);
      if (!channel?.sendDocument)
        return reply(
          `当前通道尚未接入文档附件发送。请在 Dashboard 的本会话历史中查看、下载交接文档。\n报告 ID：${args[0]}`,
        );
      await deliveryDeadline(
        channel.sendDocument(message, document, ctx.signal),
        Math.min(15_000, ctx.config.turnTimeoutMs),
        ctx.signal,
      );
      return reply(`交接文档已发送：${document.filename}`);
    }
    if (args.length > 1) throw Error('用法：/tab report [报告ID|refresh]');
    if (args[0] === 'refresh') ctx.reports.request(current.id);
    const reports =
      args[0] && args[0] !== 'refresh'
        ? [ctx.reports.readForTask(current.id, args[0])]
        : ctx.store.reports.list(current.id, 3);
    return reply(
      reports.length
        ? reports
            .map(
              (r) =>
                `报告 ${r.id} · v${r.version} · ${r.state} · ${r.outcome}\n${r.warning ?? ''}\n${r.notifications?.map(reportNotificationStatus).join('\n') ?? ''}\n${r.body ? JSON.stringify(r.body, null, 2) : '正在整理公开执行记录。'}`,
            )
            .join('\n\n')
        : '尚无结束报告；关闭会话后自动整理，或 /tab report refresh 主动生成。',
    );
  }
  if (action === 'experience')
    return reply(JSON.stringify(ctx.reports.experiences(current, args.join(' ')), null, 2));
  if (action === 'last')
    return reply(
      [...ctx.store.events(current.id, 1000)].reverse().find((e) => e.type === 'response')?.text ??
        '暂无结果。',
    );
  if (action === 'detach') {
    ctx.detach(current.id);
    return reply(
      `会话已释放。在本机运行：tab-ai native ${current.id}\n退出原生终端后 /tab attach 交回。`,
    );
  }
  if (action === 'attach') {
    ctx.attach(current.id);
    return reply('会话已交回，可继续发送消息。');
  }
  return reply(HELP);
}
