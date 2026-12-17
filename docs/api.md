# 本机 API

API 与 Dashboard 使用同一服务，默认 `http://127.0.0.1:4317`。请求携带 `Authorization: Bearer <dataDir/token>`；JSON 写入携带 `Content-Type: application/json`。服务校验 Host、Origin 和令牌，请求体最多 300 KB。

令牌代表本机所有者的全局管理能力，不是聊天用户登录。未认证返回 401，非法 Host/Origin 返回 403；资源缺失通常 404，校验或状态拒绝返回 400，未知路径 404。具体返回以端点为准。创建与副作用请求结果未知时先查询，不盲目重试。

登录页也会使用 `GET /tab-ai.png` 获取项目图标。该资源可作为机器人头像下载，仍校验 Host 和 Origin，无需 Bearer 令牌。

## 统一任务入口

### 聊天接续

以下接口只供已认证工作台调用。通道端使用 `/tab work`，不要把工作台令牌发给 Bot。

| 方法与路径                                    | 行为                                                                                                                                                                      |
| --------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/continuity`                         | 查询私聊关联、有效邀请 `invitations`、待验证申请 `requests`、已有授权、活动和投递状态。每份待领取邀请返回 `id`、`route`、`title`、`expires`。                             |
| `GET /api/continuity/invitations/options`     | 返回可选飞书私聊 `routes`（`id`、`route`、`name`）及工作台任务 `targets`（`sid`、`key`、`title`、`objective`、`createdAt`、`revision`）。                                 |
| `POST /api/continuity/invitations`            | 传入 `route`（选中私聊的 `id` 字符串）、`key` 和 `revision`（选中任务的对应值），返回 201 和有效 24 小时的单任务邀请。不会投递消息、建立授权或启动执行。                  |
| `POST /api/continuity/invitations/:id/revoke` | 撤销未领取邀请。领取后请改用授权撤销接口。                                                                                                                                |
| `POST /api/continuity/pairings`               | 提交 `account` 获得一次性私聊命令，10 分钟有效                                                                                                                            |
| `POST /api/continuity/pairings/:id/confirm`   | 核实已验证的 `sender`、`conversation` 后确认关联                                                                                                                          |
| `GET /api/task-nodes/:key/entries`            | 查询当前节点的接续授权和可用性，每项授权包含私聊输入状态和已生效的话题、群聊                                                                                              |
| `POST /api/task-nodes/:key/entries/preview`   | 提交 `link`、`scope`（node、branch、tree）、`future`、`discover`、`notify` 及 `rights` 数组（send、child、report、approve、settings、control），返回预览和 token          |
| `POST /api/task-nodes/:key/entries`           | 用预览 token 登记授权，节点或绑定发生变化时需重新预览                                                                                                                     |
| `POST /api/continuity/entries/:id/revoke`     | 提交 `version` 撤销授权，可用 `exclude` 指定只移除某个会话分支                                                                                                            |
| `POST /api/continuity/links/:id/revoke`       | 解除本人私聊关联及相关授权                                                                                                                                                |
| `POST /api/continuity/links/:id/policy`       | 提交 `workspace`（目录或别名，传 `null` 关闭）、`approve`（默认关闭）、`version`（来自 `link.personal.version`，尚未启用传 `null`）。个人策略只覆盖此后创建的工作台任务。 |
| `GET /api/continuity/requests/:id`            | 按 `GET /api/continuity` 中的 `requests` 取得待验证申请的可选节点，仅限管理端。                                                                                           |
| `POST /api/continuity/requests/:id/decision`  | 核对 `sender`、`conversation`、`phrase`。批准须另传上述列表中的节点 `key`，不传 `key` 即拒绝。10 分钟内有效。批准后仅可查找该节点，申请人还需确认接手。                   |

**读取入口**　私聊的 `input` 取值为 `direct`（直接发送，截止时间为 `focusUntil`）、`resume`（重新进入对话）、`confirm`（发送前核对）、`discover`（仅可查找）、`read`（不能补充）或 `unavailable`（已失效）。`locations` 仅列出依赖此授权的有效绑定，返回名称 `label`、操作范围 `scope`、是否为群聊 `group` 和接管时间 `since`。不返回群成员名单、话题路由和操作令牌。机器人连接状态需另行核对。

**准备邀请**　先读取 `options`，核对机器人、用户及私聊，选定一个允许接续的工作台节点。将该私聊的 `routes[i].id` 原样作为 `route`，连同 `targets[j].key` 和 `targets[j].revision` 一起提交。请勿传入完整路由对象、用户 ID 或自行构造的版本号。相同有效请求返回原邀请。每个私聊只允许一份待领取邀请，改换目标前先撤销。任务或私聊已变化时重新读取列表并核对。

**在私聊领取邀请**　本人在原飞书私聊主窗口单独发送「关联工作台」，核对指定任务后点「确认关联并继续」。确认卡最多有效 5 分钟，失效后在邀请有效期内重新发送「关联工作台」。领取只授予当前节点查看和补充权限，不开放其他任务、未来下级、审批或推送。看到「当前对话」后直接发文字，15 分钟无输入时自动退出。

**在私聊申请接续**　无邀请时在本人私聊发「接管 任务名」，点「申请关联」或「申请接续」。管理员使用 `requests` 和 `decision` 接口核对身份与单个目标。申请方点「查看申请状态」或发「查看申请」，获准后核对任务并点「继续对话」。申请和邀请各自有独立有效期。

创建独立工作台任务时可指定 `chatAccess`。省略时使用服务端个人策略，`personal` 要求目标目录有有效个人入口，`manual` 仅供后续单独授权，`private` 禁止当前任务及其下级通过聊天接续。与 `discoverLink`、`sourceSessionId` 互斥。子任务继承所属根的策略，跨目录不自动开放。旧客户端仍可使用 `mobile` 字段。两个字段取值不一致时，服务端拒绝创建。

网页接入向导 `POST /api/setup/:id/confirm` 可选传 `personal` 对象，含已验证的 `sender`、`conversation` 和默认工作区 `workspace`。省略时仅接入机器人。

会话消息可带 UUID `key` 去重。原始路由和逻辑会话保持不变。操作路径见[聊天接续](dashboard.md#从已有任务接手)。

工作台 `/work` 与管理页 `/` 使用同一份任务数据和认证。读取 `POST /api/task-nodes/models` 时传入 `agent` 和可选的 `workspace`，返回 `{models}`。服务在指定目录查询已安装的原生执行者，不创建任务或会话。

| 方法与路径                           | 行为                                          |
| ------------------------------------ | --------------------------------------------- |
| `GET /api/task-nodes`                | 返回统一目录 `{tasks}`，不启动模型或迁移      |
| `POST /api/task-nodes`               | 新建产品根任务，返回 201 目录节点             |
| `POST /api/task-nodes/:key/children` | 在指定目录节点下创建编排子任务，返回 201 节点 |

`POST /api/task-nodes/search` 需要与工作台相同的认证。提交 `{"query":"之前检查支付回调有没有重复扣款的任务"}`，去除首尾空白后长度为 1 到 4096。只读检索任务名称、目标、验收条件、交付摘要、用户消息和助手回复，返回按相关度排序的 `{hits}`。每个节点最多一条，包含 `key`、`source`（`title`、`objective`、`criteria`、`summary`、`user` 或 `assistant`）、`score`、`snippet` 和 `ranges`。高亮范围为片段内的 UTF-16 左闭右开区间。片段按纯文本处理。检索不恢复会话、不执行 Agent、不向聊天入口转发。

统一创建参数：

```json
{
  "key": "research-v1",
  "title": "研究任务",
  "objective": "明确目标，可在等待输入时为空",
  "criteria": "可核验的交付标准",
  "agent": "codex",
  "workspace": "default",
  "start": false
}
```

新建根任务和子任务都可传 `settings`，包含 `model`、可选的 `provider` 和 `effort`。有可选思考档位时必须传入其中一个，没有档位时省略。服务再次查询执行者的模型列表并校验，成功后在首轮运行前写入本节点。省略 `settings` 时沿用原生配置。

`key` 为 1–64 位字母、数字、下划线或短横线，重试同一创建使用同一个 key。title 必填、最长 60；objective 最长 8000、默认空；criteria 最长 4000、有默认值。agent、workspace 可选；workspace 接受已配置别名或已存在的绝对/`~/` 路径。

根节点可选 `sourceSessionId`；省略时按工作台任务的聊天接续策略处理，提供时沿用该会话的 IM 来源，不复制历史。子节点 `:key` 为 `session:<UUID>` 或 `task:<UUID>`，固定父级，不能更换来源；workspace 未填或必须与直接父级一致，不能用创建参数悄悄迁移父级。

`start` 默认 false，仅建立、等待输入；true 需要明确目标。延迟任务首次收到要求时登记缺失目标并开始，不因下级结果提前唤醒。

## 调度模型接口

| 方法与路径                     | 参数 / 结果                                                                                                       |
| ------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| `GET /api/tasks`               | `{tasks: TaskRecord[]}`                                                                                           |
| `POST /api/tasks`              | sourceSessionId、key、title、非空 objective；可选 criteria、agent、workspace。返回 201 TaskRecord，创建后立即执行 |
| `POST /api/tasks/:id/children` | 子任务 schema，返回 201 TaskRecord                                                                                |
| `POST /api/tasks/:id/message`  | `{text,key}`；对编排节点同 key 去重排队，对交互节点执行会话输入                                                   |
| `POST /api/tasks/:id/pause`    | 暂停节点调度并阻止后代领取队列                                                                                    |
| `POST /api/tasks/:id/resume`   | 校验祖先与会话状态后恢复                                                                                          |
| `POST /api/tasks/:id/cancel`   | 取消节点及后代，保留历史，生成取消报告                                                                            |

生命周期写入返回 200 `{task}`。只交互节点不提供调度暂停/恢复/取消，使用本会话控制；新增调度子任务会按需启用编排。

子任务参数：key（同上）、title、objective（最长 16000）、非空 criteria（最长 4000）；可选 context（最长 16000）、instructions、agent、workspace、dependencies、workspaceMode、start。未传 workspace 时默认继承直接父级目录，显式传入时使用指定目录或预设工作区别名；workspaceMode 仅为 shared，表示不自动创建 worktree；dependencies 最多 12 个已创建同级任务 UUID。start 在此底层接口默认 true，与统一网页创建入口的默认值不同。关闭、暂停和验收不是同一操作。

成果提交、进展与验收通过当前有效原生轮的受限任务工具完成，详见 [任务编排](task-orchestration.md)。

## 状态与能力

`GET /api/state` 返回 sessions、tasks、taskNodes、interactions、channels、workspaces、默认配置、agentCatalog、sessionCapabilities、sessionReportStates 和能力标记。

- `sessions` 保存执行与原生上下文；`tasks` 保存目标与调度状态。
- `taskNodes` 以稳定 key/parentKey 表达任务层级。独立任务的 sourceSessionId 只记录聊天来源。lastUserAt 取用户发言时间，lastProgressAt 取最近一次任务推进时间，忽略浏览、工具输出与常规同步。
- `taskNodes[].presentation.state` 为 `ready`、`active`、`attention`、`paused`、`completed` 或 `archived`。用 `label` 展示单一状态，用 `detail` 和 `action` 展示原因和操作。等待补充归入 `paused`，取消归入 `archived`。判断是否可继续时仍须检查任务的实际状态和会话状态。历史列表使用 `presentation.history`，归档不改变 `goalState` 对应的验收或取消结果。
- `channels[].connection` 为 starting/ready/error，表示启动状态，不是持续健康检测；不返回凭证。
- `sessionCapabilities[id].plans` 决定原生待办入口，不能只看 Agent 名称。
- `sessionReportStates` 只含报告更新时间索引，正文单独分页读取。

状态支持 ETag / If-None-Match，未变化返回 304。服务端仍构造状态投影，不承诺服务端零计算或流式推送。

## 会话控制

以下路径均以 `/api/sessions/:id` 为前缀；不存在 Session 返回 404。

| 子路径                     | 方法 / 参数                               | 行为                                                                          |
| -------------------------- | ----------------------------------------- | ----------------------------------------------------------------------------- |
| `/events`                  | GET                                       | 最近 200 个公开框架事件，无分页                                               |
| `/transcript`              | GET `?before=&stage=`                     | 实际输入、公开回复与工具事件，120 条分页；可按本 Session 的执行阶段 UUID 筛选 |
| `/messages`                | POST `{text}`                             | 本节点工作输入；编排节点排队                                                  |
| `/begin`                   | POST                                      | 开始已保存的初始化任务                                                        |
| `/stop`、`/close`、`/open` | POST                                      | 停止本轮、归档任务并关闭会话、取消归档并打开会话                              |
| `/settings`                | GET / POST `{settings,revision}`          | 原生模型能力与本会话设置，乐观版本校验                                        |
| `/replace-workspace`       | POST `{workspace}`                        | 当前绑定的空闲节点原地改目录，返回 201 Session；已有历史要求适配器支持        |
| `/reset`                   | GET / POST `{revision}`                   | 查询能否重置或确认重置；任务节点保持身份，交互节点接续关系并归档原记录        |
| `/detach`、`/attach`       | POST                                      | 原生终端交接；detach 返回 command/cwd                                         |
| `/maintenance`             | GET                                       | 压缩能力、占用、revision、可选 lastCompaction                                 |
| `/compact`                 | POST `{revision}`                         | 受理原生压缩，返回 202；需查询实际结果                                        |
| `/loops`                   | GET                                       | 已接入的持续项与 revision                                                     |
| `/loop-stop`               | POST `{loopId,revision}`                  | 停止精确来源并等待确认                                                        |
| `/im-entry`                | GET / POST `{revision,confirmedUnknown?}` | 补建原 Bot/聊天的飞书入口；unknown 须明确确认，不是通道迁移                   |

工作、下载、维护、排队输入、终端占用及绑定变化分别校验，不允许旧面板覆盖新状态。只影响选中节点，已有子节点目录不随之修改。

`POST /api/sessions` 是内部上下文创建接口，参数 agent、workspace（必须为已配置别名）、可选 instructions，返回 201 Session。`POST /api/sessions/:id/children` 创建只交互子节点，参数 key、title、可选 objective/agent/workspace/instructions；不复制历史或自动执行目标，父级已启用编排时委托 Task 服务创建等待输入的子任务，仍需验收，不能指定与直接父级不同的目录。产品新建统一使用 `/api/task-nodes`。

## 审批与提问

`GET /api/state` 将等待上级回答的提问单列在 `delegatedQuestions`，此时 `interactions` 中没有该提问。每项包含请求 `id`、提问方 `sessionId`、当前代答方 `parentSessionId` 和 `parentTitle`、题目 `questions` 及代答截止时间 `deadline`（毫秒时间戳）。

用户接管时，向 `POST /api/sessions/:id/takeover-question` 提交 `{"id":"<请求 UUID>"}`。路径使用提问方的 `sessionId`。接管后刷新 `/api/state`，在 `interactions` 中找到原请求，再通过下方接口回答。接管不会延长原提问的有效期。请求已结束或会话不匹配时，服务拒绝接管。

`POST /api/sessions/:id/answer` 接受 `{id,answer}`。审批答案为 `{allow:boolean,scope?:"once"|"session"|"class",offerId?:string,cancel?:boolean}`，只允许请求实际提供的决定；问题答案为 `{answers:{问题ID:[答案]}}`。MCP 表单可附 action 为 accept/decline/cancel，拒绝或取消时答案为空，按原 schema 还原类型。无效答案不结算原请求。

`GET /api/sessions/:id/approval-policy` 返回 `frameworkMode/frameworkModes`、`nativeSource`（inherit/session）、`nativeModes/nativeOptionsLoaded`、最近的 `nativeState`、覆盖说明及 `mode/defaulted/revision/canRevoke`。执行策略字段包括 `executionPolicy`、`executionPlan`、`executionCapabilities`、`executionPresets` 和 `executionLabel`。普通读取不探测 Agent。加 `?refresh=1` 可核验当前版本支持的策略，不启动用户任务。

向同一地址 POST 时，使用最新的 `revision`，以下三种请求只能选一种。

| 用途                       | 请求体                                                   | 生效范围                                                                                                                                                       |
| -------------------------- | -------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 设置执行策略               | `{executionPolicy:{version:1,preset,boundary},revision}` | 显式选择执行范围时才传给原生。运行中保存会排队，下一轮启动时核验                                                                                               |
| 首次审批时设置后续轮次     | `{futureTurns:{requestId,preset},revision}`              | 仅限带 `futureTurnChoice` 的待审批请求。先读取原生能力，从支持的 `risk`、`ask`、`quiet` 中选择。服务端固定沙箱类型，只设置本会话后续轮次，当前请求仍需单独答复 |
| 调整原有审批设置或撤销授权 | `{mode,frameworkMode?,revision,revoke?}`                 | `frameworkMode` 可选 risk-based、manual 或 native。使用 `mode=native` 沿用原生配置。指定其他原生选项前需核验能力。此操作不修改共享配置或沙箱                   |

工具答复的旧选项 `scope:auto` 已停用。使用 `scope:class` 时必须将当前请求的 `approvalOffer.id` 作为 `offerId` 提交，框架只向原生回传单次允许。详见[会话执行策略](execution-policy.md)、[审批策略](session-approvals.md)和 [MCP 交互](mcp-elicitation.md)。

`GET /api/sessions/:id/approval-grants` 返回 `{items,automation,revision,releasePending}`。使用最新 `{revision,epoch:automation.epoch}` 向同一会话的 `/approval-grants/:grantId/revoke`、`/approval-automation/pause` 或 `/approval-automation/resume` 发 POST。返回最新审批策略。版本过期、跨会话或过期授权会被拒绝。批量清除仍使用审批策略接口的 `revoke:true`，不会修改排队设置。

`GET /api/sessions/:id/approval-audit` 返回 `{items,metrics}`。指标针对整个会话，口径见[审批设计](risk-based-approvals-design.md)。列表最多返回 100 条最近请求，含请求身份、最新风险/规则、决定来源及原生回执状态；不返回原始证据载荷。不重放操作。认证与会话范围沿用其他 Dashboard 管理接口。

## 记录、待办与交付

| 路径                             | 查询 / 参数                                                          | 返回                                                    |
| -------------------------------- | -------------------------------------------------------------------- | ------------------------------------------------------- |
| `GET /api/sessions/:id/records`  | kind=approvals/tools，limit=1–50（默认30），before=事件ID，q 最长200 | items、nextBefore；不受对话200条限制                    |
| `GET /api/sessions/:id/todos`    | limit=1–50（默认10），before=事件ID                                  | supported、currentRun、plans、nextBefore、note          |
| `GET /api/sessions/:id/reports`  | before=会话内版本                                                    | reports，每页20份、版本倒序                             |
| `POST /api/sessions/:id/reports` | 可选 UUID key                                                        | 202 与持久报告请求，同 Session/key 幂等                 |
| `GET /api/experiences`           | 可选 sessionId、q                                                    | 对应范围的经验与来源；本机管理员省略 sessionId 可查全局 |

工具按 runId/toolId 合并最后快照，审批按真实终态展示；缺失结果不猜测成功。原生待办按当前能力显示，轮次结束不自动完成剩余步骤。报告生成不启动工作任务或改变验收状态。详见 [执行记录](execution-records.md)、[待办](agent-plans.md)、[交付报告](session-reports.md)。

`GET /api/sessions/:id/usage?before=<cursor>&limit=20` 返回 `tokenInformation`、`runs` 和 `nextBefore`；limit 为 1–50。`tokenInformation.cumulative`（当前原生会话）、`taskCumulative`（跨多次重置与压缩的本任务累计）、`currentRound` 与可选 `subtree`（本任务及全部递归子任务总计，单会话查询含 `children` 明细）包含合计、输入、输出、缓存读取/写入、思考明细、缓存读取占输入、作用域、采样时间和完整性；顶层 context/contextAt 表示上下文及其独立采样时间。轮次记录提供执行类型、状态、分项和来源，不公开内部基线。`GET /api/state` 的 `tokenUsage: true` 表示支持用量页，`sessionUsage` 是按会话 ID 索引的已有摘要（含 `taskCumulative` 与不含 `children` 的 `subtree`），不逐会话扫描原生历史；打开单会话用量页时可只读补查 Codex。所有查询沿用 bearer/Host/Origin 边界，不调用模型或改变会话更新时间。

会话 `maintenance` 与 `records` 查询附带 `tokenInformation`，提供与聊天信息区一致的上下文、消耗及口径详情；`maintenance.lastCompaction.tokens` 可包含本次压缩前后计数。`records.usage` 仅在已采集或原生历史补读的快照与当前 Agent/nativeId 匹配时返回，不复用重置前的事件作为当前用量；只读补查不改变管理 revision 和会话更新时间。缺失计数不返回伪造的零或压缩率。

## Bot 与接入向导

`POST /api/channels/:botId/role` 为 `{manager}`；`/details` 为 `{displayName,defaultWorkspace}`；`/group-mode` 为 `{chatId,mode}`，只支持飞书群。这些写入要求配置持久化服务存在。`POST /api/management` 接收 group_mode.get/set 的结构化请求，本机授权仍由入口构造。

`GET /api/setup` 查询说明、当前流程和草稿；`POST /api/setup/start` 开始；`GET /api/setup/:id` 查询；对应 POST `/verify`、`/confirm`、`/cancel` 完成验证、确认或取消。平台字段以 `setup/service.ts` 的 setupInput 为准，建议使用网页或 CLI 向导，避免重复创建结果不确定的远端应用。

## Agent 接力与执行阶段

以下接口使用现有 Dashboard 访问令牌。接力只作用于指定逻辑 Session，不新增任务或切换聊天通道。

| 接口                                            | 行为                                       |
| ----------------------------------------------- | ------------------------------------------ |
| GET /api/sessions/:id/relay                     | 执行阶段、关联报告、预览是否过期及队列状态 |
| GET /api/sessions/:id/relay-models?agent=claude | 只读目标模型和思考深度目录，不启动业务任务 |
| POST /api/sessions/:id/relay                    | 准备、确认、取消、提交核对或队列处理       |

准备请求示例：

```json
{
  "action": "prepare",
  "agent": "claude",
  "key": "client-generated-unique-key",
  "continueTask": false,
  "instructions": "优先核对测试结果"
}
```

可选 settings 与模型设置接口同结构，按目标 Agent 目录校验。返回 202 和 stage；报告后台生成，不启动目标任务。重复 key 和相同参数复用原阶段，不同参数拒绝。

确认请求：`{"action":"confirm","stageId":"目标阶段UUID","acceptFacts":false}`。报告 ready 且快照有效才激活；事实版必须明确 acceptFacts。原生上下文延迟至首次业务轮次建立；重复确认已激活阶段不重复执行。

工作台在首次执行前可向同一路径提交 `{ "action": "switch-draft", "agent": "claude", "stageId": "...", "revision": 0 }`。stageId 取当前阶段，revision 取 settingsRevision，缺省为 0。仅适用于未执行、无原生上下文、无排队任务的初始草稿。切换前后都检查绑定和版本，核验目标能力，清除旧模型与临时授权，保留任务、会话、初始阶段和子任务。普通 prepare 操作另支持 expectedStageId 和 expectedRevision，用于拒绝其他端已修改的配置。

同一入口还支持 cancel、retry-input、acknowledge-input、resume-queue、retry-queue、dismiss-queue，均需 stageId。未知输入不自动重放；retry-input 和 retry-queue 是用户核对后的明确重试。流程见 [Agent 接力](agent-relay.md)。

Agent 接力的 prepare 请求还可携带目标 Agent 支持的 `approvalPolicy`；未指定时继承已设置的可移植 executionPolicy 并重新核验目标能力；没有此策略时使用目标默认。不继承来源原生临时许可。prepare 也可显式提供目标支持的 executionPolicy，与 approvalPolicy 互斥。`GET /api/sessions/:id/relay-models?agent=...` 同时返回 `approvalModes` 和 `defaultApprovalPolicy`，供预览选择。relay 响应中的阶段包含轻量的 `inputReceipt` / `reportRead`（均在 transition 下），对话 transcript 返回服务端 `task_report_read` 事件。输入快照的 sending 不代表原生受理；submitted 带 receipt 时才有本版本的受理依据，历史无回执记录不据此推断成功。
