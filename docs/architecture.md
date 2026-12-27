# 当前架构

运行时为一个本机 Node.js 服务，连接多个 Bot 和原生 Agent 运行时。核心原则见 [设计原则](design-principles.md)，存储见 [数据库](database.md)，功能边界见 [能力说明](capabilities.md)。

## 组件

```mermaid
flowchart TD
  IM[飞书 / 企微 / 微信 / 钉钉] --> CH[Channel: 身份与消息归一化]
  CH --> M[Manager: 路由与会话控制]
  WEB[Dashboard / CLI] --> API[认证 HTTP API]
  API --> M
  M --> R[独立受限意图分类器]
  M --> T[Tasks: 树 / 队列 / 验收 / 依赖]
  M --> TOP[Topics: 交互话题关联与报告]
  M --> REP[SessionReports: 交付与经验队列]
  M --> RELAY[AgentRelay: 预览 / 报告屏障 / 激活]
  RELAY --> REP
  RELAY --> STAGE[AgentStages: 当前执行阶段与历史]
  REP --> SUM[独立受限总结器]
  M --> AD[AgentAdapter]
  AD --> C[Codex app-server]
  AD --> TC[TRAE CLI app-server]
  AD --> AGY[Antigravity CLI ACP]
  AD --> A[Claude Code SDK]
  AD --> O[OpenCode HTTP / SSE]
  AD --> P[Pi stdio RPC]
  AD --> H[公开输出 / 工具 / 审批 / 待办 hooks]
  H --> M
  M --> CH
  M --> DB[(SQLite)]
  T --> DB
  TOP --> DB
  REP --> DB
```

`runtime.ts` 取得数据目录锁，建立 Store、Manager、适配器、连接器与 SetupService，启动认证网页和各独立 Channel。某连接器初始化失败不关闭网页或其他通道。连接器启动成功后继续上报重连、恢复和错误状态。启动超时后丢弃该连接器的迟到回调。

### 核心模块

- `src/web/server.ts` 校验 Host、Origin 和访问令牌，分发健康检查、静态资源和 API 请求。`src/web/routes/*` 按 SSE、接入配置、聊天接续、通道、任务和会话拆分路由。`src/web/http.ts` 统一处理 JSON 请求与响应、`HttpError` 和静态资源。静态资源和 `/api/state` 支持 ETag 条件请求与 gzip 压缩，工作区文件仍按 Range 流式传输。
- Store 用 `stateRevision` 跟踪状态写入和影响总览的事件，用 `eventRevision` 跟踪事件写入。`/api/state` 缓存键结合 `stateRevision`、运行活动和实时状态，普通输出追加时可复用总览。检测到其他 SQLite 连接写入时，两个版本号一起递增。
- SQLite 的 `events_fts` 是以 `events` 为外部内容的 FTS5 索引，由触发器同步 `user` 和 `assistant` 消息。检索优先用 trigram，环境不支持时尝试 unicode61。索引不可用或查询无法可靠筛选候选会话时，回退到原文匹配。
- Dashboard 直接加载浏览器 ESM。`npm run check` 先检查服务端，再通过 `npm run check:web` 按 `tsconfig.web.json` 对输入补全、命令面板、脚本、Diff 等模块执行 `checkJs`。`noEmit` 保持检查只读，构建时原样复制 `src/web/public` 到 `dist/web/public`。
- `transcript-view.js` 按会话和运行序号合并 SSE `stream_delta` 与 `GET /api/sessions/:id/live-stream` 快照，按动画帧刷新临时预览。正式记录独立增量加载，工具组和工具项按键原地更新。Markdown 与代码高亮用 DOM 文本节点构造，可复制原文；本地图片经鉴权读取，切换会话时释放对象 URL，网络图片仅展示说明。
- `/analytics` 与顶栏 **Analytics** 共用 `usage-analytics.js`，进入视图时按需加载。认证接口 `/api/analytics/usage` 由 `src/core/usage-analytics.ts` 聚合用量账本，按 UTC 时段和 Agent 提供趋势数据。前端以 SVG 绘图，切换筛选或离开时取消旧请求。`/sessions/:id` 子路由按时间范围提供会话明细，`/export` 子路由按全局筛选导出 CSV 或 JSON。
- `scripts-drawer.js` 通过 `GET /api/sessions/:id/scripts` 发现工作区脚本，向 `POST /api/sessions/:id/scripts/run` 只提交 `scriptId`。`src/core/project-scripts.ts` 执行前重新扫描当前目录，按 ID 解析命令，以 `execFile` 传入参数数组并限制时间与输出大小。路由将运行摘要写入会话系统事件。
- `diff-drawer.js` 通过 `⌘D` / `Ctrl+D` 打开，按需读取 `/api/sessions/:id/git/status` 和 `diff`。切换会话时取消旧请求，轮次结束后刷新。抽屉与对话工具卡共用 `highlightCode` 展示补丁。提交按路径发送，回滚由服务端先创建安全快照。
- 工作台创建任务和子任务时通过 `workspaceMode` 选择共享目录或独立 Git Worktree。侧栏结合 `state.workspaceConflicts` 和本地目录统计显示并发写入。抽屉清理工作树前在页内确认，再调用 `git/worktree/remove`。
- 后台保留 SSE，通过条件请求更新待办和执行结果，暂停对话绘制。回到前台时同步记录与实时快照。`notifications.js` 管理标题计数和可选的桌面及声音提醒。
- 网页区分已取消和已归档，两者仍按历史记录筛选。`buildContinuationDraft` 继承工作目录和执行者，使用现有创建接口在可用的原父节点下或根层级新建任务。
- `src/web/public/split-pane.js` 管理工作台分屏偏好、候选会话和状态文字。工作台支持侧栏指定副栏、调整分屏比例、独立停止和按栏清除未读。`app.js` 按会话分发同一条 SSE 连接的通知，两栏各自使用 `transcript-view.js` 维护增量游标、请求取消和滚动位置。对话列表与全局待办抽屉共用 `approval-card.js` 渲染审批风险、脱敏预览、事实和操作。
- `src/core/manager.ts` 保留 `Manager` 入口。`Manager.command()` 将消息、当前会话和类型化的 `CommandRouterContext` 交给 `src/core/manager/command-router.ts` 的 `routeChatCommand`，由它分派 `/tab` 命令并调用已有的授权、会话和任务操作。`src/core/manager/` 分别处理 Store 变更与事件订阅、任务节点批量操作、执行策略和交互审批。HTTP 批量接口与单节点操作共用同一套目标校验。
- `src/core/continuity.ts` 的 `TaskContinuity` 协调聊天接续。`src/core/continuity/` 管理数据结构、授权与可见范围、确认凭据、卡片和通知队列。`ContinuityStore` 复用 Store 的 SQLite 连接与事务。重启时，发送中断的提醒标为未确认，避免重复投递。
- 四个 IM 适配器通过 `ChannelCapabilities` 声明通道能力。`src/channels/capabilities.ts` 的 `channelCapabilities()` 对未声明能力的通道按方法推断。能力标记描述通道实现，具体请求仍需校验用户和平台权限。

## 消息与管理路由

1. Channel 从真实事件获取 Bot、发送者、聊天、话题/引用、原文和支持的附件引用。
2. Manager 校验授权、群触发模式和去重；被动群参考不执行命令、模型或下载。
3. `/tab`、明确的关闭/恢复/菜单短语及限定范围的状态/数量查询直接处理。
4. 其他自然语言由独立分类器判断，输入限于当前文本、近期三条用户消息、附件名称和可信能力标记；不恢复工作会话。
5. 决定经 schema、原文与当前绑定验证，进入新节点、任务、附件、群模式、目录、报告或继续工作路径。
6. 分类服务暂不可用时普通工作继续原上下文；涉及管理修改仍要求明确命令。等待 10 秒、冷却 30 秒，不重复向普通工作输出管理识别错误。
7. 工作请求启动/恢复当前 Session；编排输入进入 TaskJob。公开消息按顺序投递，最终结果不重复发送；未知投递不自动重跑 Agent。

分类与总结使用不同受限实例，内部串行、无工具权限。Codex 和 TRAE CLI 每次新建 ephemeral thread，Claude 使用不持久化查询，Antigravity CLI 使用受限的 `--print --output-format json --json-schema --disable-slash-commands --sandbox`，Pi 使用无工具、无扩展的临时 RPC 会话。分类与总结使用 `topicRouterAgent`，可选 Codex/TRAE CLI/Antigravity CLI/Claude/Pi；默认按执行者推导，不能配置为 OpenCode。

## 统一任务与独立 Session

产品目录由 TaskCatalog 统一投影。TaskRecord 管理目标、root/parent、依赖、结果 revision 与调度能力；Session 管理 nativeId、目录、模型、执行状态和交互。创建中的任务可暂时没有 Session；只交互节点不会因为进入任务表就被自动调度。

Route 的 platform/account/conversation/thread/sender 共同隔离。Binding 选择当前 Session；归档不删除历史。Task.parentId 决定验收层级，根任务 sourceSessionId 只是入口来源。只读分支索引不赋予跨 Bot、聊天或用户的管理能力。

旧数据可在持有服务同一实例锁时全量回填。迁移先备份并在写事务内复核快照，保留原生 ID、历史与绑定，不生成历史执行队列。

## 原生适配

| Agent           | 执行与恢复                                                         | 管理能力                                                       |
| --------------- | ------------------------------------------------------------------ | -------------------------------------------------------------- |
| Codex           | app-server stdio；start/resume 同一 nativeId，turn/start           | 模型/思考、压缩、goal、待办、原生审批；会话授权时保留专属进程  |
| TRAE CLI        | 原生 app-server stdio；start/resume 同一 nativeId，turn/start      | 模型/思考、压缩、待办、原生审批与终端交接；按原生能力处理扩展  |
| Antigravity CLI | 原生 ACP stdio（`agy acp`）；new/resume/load 同一 nativeId，prompt | 模型/思考、模式策略、待办、精确请求范围授权、HTTP MCP 任务工具 |
| Claude Code     | SDK query；原生 preset + user/project/local 配置，resume 原生 ID   | 模型、压缩、原生权限规则；待办按实际工具发现                   |
| Pi              | 原生 stdio RPC，每轮按原生 JSONL 会话文件恢复                      | 模型/思考、压缩、用量、执行前审批和 HTTP MCP 任务工具          |
| OpenCode        | 独立 loopback serve，随机认证，HTTP/SSE；按原生 ID 恢复            | 模型、压缩、待办、精确请求范围授权；每轮关闭服务               |

同一 Session 同时只有一个工作/维护轮。原生历史与 app-server 进程是否持续存在是不同维度；默认逐轮恢复不会清空历史，也不保证或否定提供方的 prompt cache 命中。详见 [审批与上下文](session-approvals.md)。

Task 与逻辑 Session 稳定，当前 Agent/nativeId 由执行阶段投影。更换 Agent 使用 [接力流程](agent-relay.md)：冻结报告、预览确认、原子激活新阶段；再次选择旧 Agent 仍新建原生上下文，读取截至上一阶段的版本报告。报告未就绪不会启动目标业务轮，激活期间输入持久排队，未知提交结果要求人工核对。

新 Codex/TRAE CLI 线程注册动态任务工具；恢复的非动态线程与其他后端使用会话专属 loopback MCP，服务身份统一为 `tab_ai_tasks`。端点按 Session 存续，授权只在当前有效轮生效，不暴露 Dashboard token。工具及范围见 [任务编排](task-orchestration.md)。

## 上下文与工作目录

原生指令、可信通道背景、显式会话附加指令组合传入适配器。群参考、任务简报、报告和版本索引作为资料附加；不会复制父/兄弟完整对话，也不输出私有推理。

新节点继承直接父级目录，Agent 可显式选择。当前绑定的空闲节点在无排队输入时可改自身目录；已有历史要求适配器声明支持，目前 Codex/TRAE CLI/OpenCode 支持，Claude、Antigravity CLI 和 Pi 的已有会话保持原目录。其他节点目录、nativeId 和设置保留；不自动创建 worktree。

## 调度、报告与恢复

Tasks 统一服务聊天、网页和任务工具。持久输入由并发、祖先状态、当前授权、依赖和会话占用共同约束；不同节点可并行，同节点串行。结果先进入 review，由直接父级按 revision 验收。新工作使当前祖先结论失效，历史版本继续留存。

交互话题通过 Topics 保存关联和阶段/最终报告，默认主会话统筹，无开关；编排节点使用 Tasks 的验收和依赖机制。两种内部执行路径都投影为任务，不要求用户切换目录分类。

SessionReports 在关闭、取消、提交成果时整理交付报告与有来源的经验。报告先持久化，等待源轮收尾后生成；下游依赖已验收成果及匹配报告，固定读取版本。生成失败可降级为明确标注的事实摘要，不重跑工作。

服务取得数据目录锁后，以 `{ recover: false }` 打开 Store，随即调用 `store.recover()`，再创建 Manager。恢复将运行中的 Session 和 TaskJob 标为中断或待核对。未开始的输入可恢复，待生成报告沿用原 ID 和版本，旧审批不会重新生效。线上只读检查使用 API 或只读 SQLite 连接。

## 权限与平台边界

聊天授权由 Bot allowedUsers、原聊天/用户、当前绑定与动作范围决定。全局管理中心仅 Manager Bot 已授权单聊；本分支只读总览无需 Manager。Dashboard bearer 是本机全局管理能力，不提供多租户 RBAC。

Channel 按实际能力实现话题、下载、卡片、交互和进度。飞书是原生话题，其他通道使用虚拟路由；企微补读是显式白名单的按需 CLI 读取，个人微信仅文字私聊。平台缺权限不会由本地设置或提示词补齐。

文件与原生用户配置可能在同系统账号共享；框架过滤平台凭据，但没有 OS 租户沙箱或自动文件冲突解决。不提供跨 IM 自动迁移。运维与故障处理见 [运行维护](operations.md)。
