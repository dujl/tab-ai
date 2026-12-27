# 本机 API

API 与 Dashboard 使用同一服务，默认 `http://127.0.0.1:4317`。请求携带 `Authorization: Bearer <dataDir/token>`；JSON 写入携带 `Content-Type: application/json`。服务校验 Host、Origin 和令牌，请求体最多 300 KB。

令牌代表本机所有者的全局管理能力，不是聊天用户登录。未认证返回 401，非法 Host/Origin 返回 403；资源缺失通常 404，校验或状态拒绝返回 400，未知路径 404。具体返回以端点为准。创建与副作用请求结果未知时先查询，不盲目重试。

登录页也会使用 `GET /tab-ai.png` 获取项目图标。该资源可作为机器人头像下载，仍校验 Host 和 Origin，无需 Bearer 令牌。

## 实时事件流

`GET /api/events/stream` 返回 UTF-8 编码的 `text/event-stream`。使用 `fetch` 发送 `Authorization: Bearer <token>` 和 `Accept: text/event-stream`。查询参数中的令牌无效。服务校验 Host 和 Origin，每个实例最多同时接入 64 条流。达到上限或服务正在关闭时返回 503 和 JSON 错误。

连接建立后立即收到当前版本。每帧以空行结束，`event` 是事件名，`data` 是 JSON 对象。

```text
event: state_version
data: {"version":42}

```

| 事件                  | data 字段                           | 客户端处理                                                                                       |
| --------------------- | ----------------------------------- | ------------------------------------------------------------------------------------------------ |
| `state_version`       | `version`                           | 首次连接、重连和状态变化时刷新 `GET /api/state`。连续写入在 40 毫秒内合并。                      |
| `transcript_event`    | `sessionId`、`eventId`、`eventType` | 对话记录新增或原地更新。按会话增量读取 transcript，同时使用 `after`、`updatedAfter` 和 `minId`。 |
| `interaction_changed` | `sessionId`、可选的 `requestId`     | 审批或提问已创建、回答、超时或取消，重新读取待处理列表。                                         |
| `channel_state`       | `channelId`、`state`                | 机器人连接状态变化，刷新渠道状态。                                                               |
| `heartbeat`           | `at`                                | 每 20 秒发送一次服务器时间戳（毫秒），无需刷新。                                                 |

事件流只发送变更通知，不包含对话正文、审批参数或回答。版本号仅在当前进程内有效，配置变化时可能重复。服务不回放断线期间的事件，重连时应重新同步状态和当前对话。401 时停止重试，更新令牌后再连接。

## 健康探针和运行配置

`GET /healthz` 校验 Host 和 Origin，无需令牌。正常返回 200，关闭中返回 503，届时 `ok` 为 false、`closing` 为 true。探针不读取任务树和事件表，仅返回以下摘要。渠道总数还包括启动和重连中的渠道。

```json
{
  "ok": true,
  "closing": false,
  "version": "0.4.0",
  "uptimeSec": 120,
  "activeRuns": 1,
  "channels": { "total": 2, "ready": 1, "error": 0 }
}
```

`GET /api/state` 保留可用别名数组 `workspaces`，并返回 `workspacePaths`（别名到真实绝对路径）、`unavailableWorkspaces`（不可用别名到展开路径，默认空对象）和 `turnTimeoutMs`。响应中的 `concurrency` 包含当前运行数 `active` 和并发上限 `limit`，例如 `{"active": 6, "limit": null}` 表示有 6 个运行且不限并发。此接口和下面的写入接口均需 Bearer 令牌。

`POST /api/config/runtime` 接受以下五个字段中的一个或多个。省略字段保留原配置，提供 `workspaces` 时替换整个映射，删除别名时须确保全局和渠道默认目录仍有效。

```json
{
  "workspaces": { "default": "/srv/project", "docs": "~/docs" },
  "defaultWorkspace": "default",
  "defaultAgent": "codex",
  "turnTimeoutMs": 14400000,
  "maxConcurrentRuns": null
}
```

`maxConcurrentRuns` 接受正整数（如 `64`）或 `null`（默认不限并发）。更新时省略此字段保留当前上限，显式传入 `null` 解除上限。调高或解除上限会立即重新检查队列，调低上限不会中断已有运行。

新增或变更的目录须存在，相对路径按配置文件所在目录解析。`turnTimeoutMs` 为至少 1000 的整数。校验成功后原子写入配置并立即更新内存，返回 200 和五项生效配置及 `unavailableWorkspaces`。未知字段、无效目录或参数返回 400。未启用配置文件持久化或正在关闭时返回 503。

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

**批量操作**　`POST /api/task-nodes/batch` 接受 `{"action":"archive","targets":[{"sessionId":"<UUID>"},{"taskId":"<UUID>"}]}`。每批 1 到 100 项，每项至少有一个 ID，两个 ID 必须指向同一节点。请求结构错误返回 400。通过校验后按顺序独立执行，即使部分失败也返回 200 和 `{action,results,summary}`。每条结果含 `id`（优先用 sessionId）、原始目标字段、`ok` 和失败时的 `error`。汇总含 `total`、`succeeded`、`failed`。

- `archive` 调用会话关闭流程，重复关闭成功。关闭会停止当前轮并保留历史。
- `pause` 暂停任务调度或停止普通会话的当前轮。已暂停或无活动轮的普通会话可重复操作。
- `resume` 先打开已关闭的会话，再按原有恢复条件继续暂停或受阻的任务。
- `cancel` 取消编排任务及后代。普通会话按关闭处理。

**任务模板**　`GET /api/task-templates` 按最近修改时间返回 `{templates}`。使用 `POST /api/task-templates` 创建（201），`PUT /api/task-templates/:id` 完整替换（200），均返回 `{template}`。模板包含服务端生成的 `id`、`createdAt`、`updatedAt`。使用 `DELETE /api/task-templates/:id` 删除（200，`{ok:true,id}`）。更新或删除不存在的模板返回 404。

写入要求 `name` 去除首尾空白后为 1 到 80 字符。可选 `workspace`、`agent`、`settings`、`executionPolicy`、`instructions`（最多 4000 字符）、`criteria`（最多 2000 字符）。每个实例最多 100 个模板，超限或字段无效返回 400。创建任务时再次按目录和执行者校验模型及执行策略。

`POST /api/task-nodes`、`POST /api/task-nodes/:key/children` 可传 `executionPolicy` 和 `instructions`。`POST /api/tasks` 与 `POST /api/sessions` 也可传 `instructions`。这些创建接口的附加指令最多 4000 字符，在首轮前保存到会话。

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

| 方法与路径                     | 参数 / 结果                                                                                                                     |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------------------------- |
| `GET /api/tasks`               | `{tasks: TaskRecord[]}`                                                                                                         |
| `POST /api/tasks`              | sourceSessionId、key、title、非空 objective；可选 criteria、agent、workspace、instructions。返回 201 TaskRecord，创建后立即执行 |
| `POST /api/tasks/:id/children` | 子任务 schema，返回 201 TaskRecord                                                                                              |
| `POST /api/tasks/:id/message`  | `{text,key}`；对编排节点同 key 去重排队，对交互节点执行会话输入                                                                 |
| `POST /api/tasks/:id/pause`    | 暂停节点调度并阻止后代领取队列                                                                                                  |
| `POST /api/tasks/:id/resume`   | 校验祖先与会话状态后恢复                                                                                                        |
| `POST /api/tasks/:id/cancel`   | 取消节点及后代，保留历史，生成取消报告                                                                                          |

生命周期写入返回 200 `{task}`。只交互节点不提供调度暂停/恢复/取消，使用本会话控制；新增调度子任务会按需启用编排。

子任务参数：key（同上）、title、objective（最长 16000）、非空 criteria（最长 4000）；可选 context（最长 16000）、instructions、agent、workspace、dependencies、workspaceMode、start。未传 workspace 时默认继承直接父级目录，显式传入时使用指定目录或预设工作区别名；workspaceMode 仅为 shared，表示不自动创建 worktree；dependencies 最多 12 个已创建同级任务 UUID。start 在此底层接口默认 true，与统一网页创建入口的默认值不同。关闭、暂停和验收不是同一操作。

成果提交、进展与验收通过当前有效原生轮的受限任务工具完成，详见 [任务编排](task-orchestration.md)。

## 状态与能力

`GET /api/state` 返回 sessions、tasks、taskNodes、interactions、channels、workspaces、默认配置、agentCatalog、sessionCapabilities、sessionReportStates 和能力标记。

响应带有基于未压缩 JSON 的 SHA-256 `ETag`。轮询时将上次的值（含引号）放入 `If-None-Match`，内容相同则返回 `304 Not Modified` 和空响应体。客户端仍应拉取当前会话的对话增量。请求接受 `gzip` 且 JSON 大于 1024 字节时，服务端返回 `Content-Encoding: gzip`，并通过 `Vary: Accept-Encoding` 区分编码。

- 有活动轮次的会话携带 `activeRun`，含毫秒时间戳 `startedAt` 和可选的当前工具名 `tool`。仅在内存中维护，结束后省略，不含工具输入输出。
- `sessions` 保存执行与原生上下文；`tasks` 保存目标与调度状态。
- `taskNodes` 以稳定 key/parentKey 表达任务层级。独立任务的 sourceSessionId 只记录聊天来源。lastUserAt 取用户发言时间，lastProgressAt 取最近一次任务推进时间，忽略浏览、工具输出与常规同步。
- `taskNodes[].presentation.state` 为 `ready`、`active`、`attention`、`paused`、`completed` 或 `archived`。用 `label` 展示单一状态，用 `detail` 和 `action` 展示原因和操作。等待补充归入 `paused`，取消归入 `archived`。判断是否可继续时仍须检查任务的实际状态和会话状态。历史列表使用 `presentation.history`，归档不改变 `goalState` 对应的验收或取消结果。
- `channels[].connection.state` 为 `starting`、`ready`、`reconnecting` 或 `error`。同级的 `at` 是最近一次状态更新的毫秒时间戳，`detail` 提供说明，不返回凭证。
- `sessionCapabilities[id].plans` 决定原生待办入口，不能只看 Agent 名称。
- `sessionReportStates` 按会话列出报告更新时间和最新收到的交接事件 ID，正文单独分页读取。

服务端复用已序列化的状态和压缩结果。数据库写入、通道连接变化或待办过期等情况会触发重新计算。

## 会话控制

用 `GET /api/sessions/:id/settings` 获取 `settings`、`revision` 和 `capabilities`，以及可选的 `pendingSettings`、`settingsQueueResult`。向同一路径 POST `{settings,revision}`，成功返回 200 和包含 `queued` 的会话。运行或等待时 `queued` 为 true，`pendingSettings` 含 `id`、`settings`、`at`，当前轮继续使用原模型。每次保存都递增版本，后一次覆盖排队值。结束时或下次启动前应用并记录 `settingsQueueResult`（`id`、`state`、`message`、`at`）。空闲时立即保存并清除排队信息。版本过期、模型或档位无效、原生终端接管期间返回 400。

以下路径均以 `/api/sessions/:id` 为前缀；不存在 Session 返回 404。

| 子路径                     | 方法 / 参数                                                    | 行为                                                                          |
| -------------------------- | -------------------------------------------------------------- | ----------------------------------------------------------------------------- |
| `/events`                  | GET                                                            | 最近 200 个公开框架事件，无分页                                               |
| `/transcript`              | GET `?stage=&before=` 或 `?stage=&after=&updatedAfter=&minId=` | 实际输入、公开回复与工具事件，120 条分页；可按本 Session 的执行阶段 UUID 筛选 |
| `/messages`                | POST `{text,key?,inputVersion?,steerRunId?}`                   | 工作输入，可追加到当前轮或排队                                                |
| `/queue`                   | POST `{action,jobId,revision,...}`                             | 读取、修改、撤回或移动尚未执行的用户消息                                      |
| `/begin`                   | POST                                                           | 开始已保存的初始化任务                                                        |
| `/stop`、`/close`、`/open` | POST                                                           | 停止本轮、归档任务并关闭会话、取消归档并打开会话                              |
| `/settings`                | GET / POST `{settings,revision}`                               | 原生模型能力与本会话设置，乐观版本校验                                        |
| `/replace-workspace`       | POST `{workspace}`                                             | 当前绑定的空闲节点原地改目录，返回 201 Session；已有历史要求适配器支持        |
| `/reset`                   | GET / POST `{revision}`                                        | 查询能否重置或确认重置；任务节点保持身份，交互节点接续关系并归档原记录        |
| `/detach`、`/attach`       | POST                                                           | 原生终端交接；detach 返回 command/cwd                                         |
| `/maintenance`             | GET                                                            | 压缩能力、占用、revision、可选 lastCompaction                                 |
| `/compact`                 | POST `{revision}`                                              | 受理原生压缩，返回 202；需查询实际结果                                        |
| `/loops`                   | GET                                                            | 已接入的持续项与 revision                                                     |
| `/loop-stop`               | POST `{loopId,revision}`                                       | 停止精确来源并等待确认                                                        |
| `/im-entry`                | GET / POST `{revision,confirmedUnknown?}`                      | 补建原 Bot/聊天的飞书入口；unknown 须明确确认，不是通道迁移                   |

#### 对话增量

`GET /api/sessions/:id/transcript` 首次返回最近 120 条，按 ID 升序排列。传入 `before=nextBefore` 加载更早记录。`before` 优先于增量参数。切换会话或 `stage` 后清空游标并重新加载。

- `after` 为已加载的最大事件 ID（正整数）。单独使用时只取新 ID。
- `updatedAfter` 为已见的最大事件时间（非负整数，毫秒）。同时传入它和 `after`，才能收到 ID 不变、`at` 增大的输入受理和工具状态更新。
- 可选的 `minId` 为已加载窗口的最小 ID（正整数），限制原地更新的扫描范围。加载更早记录时同步下调此值。

增量按 ID 升序返回最多 240 条。按 ID 覆盖或追加 `events`，保留原来的历史分页游标。响应中的 `maxAt` 是本页最大时间，无变化时 `events` 为空、`maxAt` 为 0，已有游标不回退。如果满页且末条 ID 小于原 `after`，保持原时间和 ID 上界，用末条 ID 加一作为临时 `minId` 继续查完已加载窗口，再推进时间游标。后续轮询恢复窗口最小 ID。

`agent_tool` 的外置输入和输出按字段恢复。单字段超过 256 KiB 时仅返回已有的 16,384 字符预览、截断提示和 `inputBlob` 或 `outputBlob` 元数据。

#### 消息与队列

`GET /api/state` 的 `steerableRuns[sessionId]` 是允许追加输入的当前执行轮次标识。要追加到该轮，向 `/messages` 提交该值作为 `steerRunId`，同时传入消息正文 `text`、唯一的 UUID `key` 和对应任务节点的 `inputVersion`。原生 Agent 确认接收后返回 `steered: true`。省略 `steerRunId` 使用普通发送路径，编排任务忙时排队。轮次已变化或明确未送达时重新校验版本并走普通发送路径，不向新轮次追加。等待用户审批或回答时请先处理卡片。

同一消息重试时复用 `key`。追加送达状态未确认时返回 HTTP 409 和 `unconfirmedSteer: true`，服务不会自动重发或排队。核对原生会话后再决定是否用新标识重新提交。

`GET /api/state` 的 `messageQueues[taskId].items` 给出消息的 `id`、`revision` 和文本预览。`messageQueues[taskId].sendCount` 表示按当前队列预计发送给 Agent 的次数。调度时，同一任务、同一授权上下文中的连续用户消息按队列顺序用空行拼接，超过 256,000 字节时分批。内部任务指令会隔开前后的消息，优先执行和一次性授权的消息单独发送。

请求 `/queue` 时将 `id` 作为 `jobId` 传入，并使用该条消息的 `revision`。使用 `read` 读取全文，`edit` 附带 `text` 修改内容，`cancel` 撤回消息，`move` 附带 `direction`（`up` 或 `down`）和 `neighborId` 调整顺序。已出队或版本过期的请求会被拒绝。`initial: true` 表示用户创建任务时提交的目标，只能编辑、读取或撤回，补充消息不能移到目标之前。

工作、下载、维护、排队输入、终端占用及绑定变化分别校验，不允许旧面板覆盖新状态。只影响选中节点，已有子节点目录不随之修改。

`POST /api/sessions` 是内部上下文创建接口，参数 agent、workspace（可用别名、有效绝对路径或 `~/` 路径）、可选 instructions，返回 201 Session。`POST /api/sessions/:id/children` 创建只交互子节点，参数 key、title、可选 objective/agent/workspace/instructions；不复制历史或自动执行目标，父级已启用编排时委托 Task 服务创建等待输入的子任务，仍需验收，不能指定与直接父级不同的目录。产品新建统一使用 `/api/task-nodes`。

## 审批与提问

`GET /api/state` 将等待上级回答的提问单列在 `delegatedQuestions`，此时 `interactions` 中没有该提问。每项包含请求 `id`、提问方 `sessionId`、当前代答方 `parentSessionId` 和 `parentTitle`、题目 `questions` 及代答截止时间 `deadline`（毫秒时间戳）。

用户接管时，向 `POST /api/sessions/:id/takeover-question` 提交 `{"id":"<请求 UUID>"}`。路径使用提问方的 `sessionId`。接管后刷新 `/api/state`，在 `interactions` 中找到原请求，再通过下方接口回答。接管不会延长原提问的有效期。请求已结束或会话不匹配时，服务拒绝接管。

`POST /api/sessions/:id/answer` 接受 `{id,answer}`。审批答案为 `{allow:boolean,scope?:"once"|"session"|"class"|"directory",offerId?:string,cancel?:boolean}`，只允许请求实际提供的决定；问题答案为 `{answers:{问题ID:[答案]}}`。MCP 表单可附 action 为 accept/decline/cancel，拒绝或取消时答案为空，按原 schema 还原类型。无效答案不结算原请求。

`GET /api/sessions/:id/approval-policy` 返回 `frameworkMode/frameworkModes`、`nativeSource`（inherit/session）、`nativeModes/nativeOptionsLoaded`、最近的 `nativeState`、覆盖说明及 `mode/defaulted/revision/canRevoke`。执行策略字段包括 `executionPolicy`、`executionPlan`、`executionCapabilities`、`executionPresets` 和 `executionLabel`。普通读取不探测 Agent。`?refresh=execution` 仅检测执行能力，`?refresh=1` 还会读取原生审批选项，两者均不启动用户任务。

`promptCounts` 按本会话的审批规则返回 `{rule,count}` 列表，统计需人工处理的申请，含等待中、已处理及超时的请求。自动放行不计入。审批交互的 `approvalRuleCount` 是发出该申请时同一规则的累计次数，含本次。

`nativeReviewPromptCount` 仅在当前 `native-auto` 配置收到原生 `on-request` 和 `auto_review` 或其兼容名称 `guardian_subagent` 的回执后返回。它统计从 `nativeState.at` 起收到的人工申请，含待处理及超时请求。字段缺失表示尚无匹配回执，不能按零次处理。

向同一地址 POST 时，使用最新的 `revision`，以下三种请求只能选一种。

| 用途                       | 请求体                                                   | 生效范围                                                                                                                                                                      |
| -------------------------- | -------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 设置执行策略               | `{executionPolicy:{version:1,preset,boundary},revision}` | 显式选择执行范围时才传给原生。运行中保存会排队，下一轮启动时核验                                                                                                              |
| 首次审批时设置后续轮次     | `{futureTurns:{requestId,preset},revision}`              | 仅限带 `futureTurnChoice` 的待审批请求。先读取原生能力，从支持的 `native-auto`、`risk`、`ask`、`quiet` 中选择。服务端固定沙箱类型，只设置本会话后续轮次，当前请求仍需单独答复 |
| 调整原有审批设置或撤销授权 | `{mode,frameworkMode?,revision,revoke?}`                 | `frameworkMode` 可选 risk-based、manual 或 native。使用 `mode=native` 沿用原生配置。指定其他原生选项前需核验能力。此操作不修改共享配置或沙箱                                  |

工具答复的旧选项 `scope:auto` 已停用。使用 `scope:class` 或 `scope:directory` 时必须将当前请求的 `approvalOffer.id` 作为 `offerId` 提交，框架只向原生回传单次允许。两种授权不能互换。仅当 `approvalOptions` 提供 `directory` 时才可选用目录授权。显示 `approvalRisk.scope.directory` 的完整路径和操作说明后再提交。服务端绑定当前目录、权限类型和时限，客户端不能自选目录。详见[会话执行策略](execution-policy.md)、[审批策略](session-approvals.md)和 [MCP 交互](mcp-elicitation.md)。

`GET /api/sessions/:id/approval-grants` 返回 `{items,automation,revision,releasePending}`。每项框架授权的 `persistence` 为 `turn` 或 `session`，分别代表本轮或本会话。仅在卡片提供对应选项时可以提交 `scope:session`。授权后会立即重新核验同一会话的待审批请求，命中授权的请求会自动通过。使用最新 `{revision,epoch:automation.epoch}` 向同一会话的 `/approval-grants/:grantId/revoke`、`/approval-automation/pause` 或 `/approval-automation/resume` 发 POST。返回最新审批策略。版本过期、跨会话或过期授权会被拒绝。批量清除仍使用审批策略接口的 `revoke:true`，不会修改排队设置。

`GET /api/sessions/:id/approval-audit` 返回 `{items,metrics}`。指标针对整个会话，口径见[审批设计](risk-based-approvals-design.md)。列表最多返回 100 条最近请求，含请求身份、最新风险/规则、决定来源及原生回执状态；不返回原始证据载荷。不重放操作。认证与会话范围沿用其他 Dashboard 管理接口。

## 工作区脚本

`GET /api/sessions/:id/scripts` 按顺序读取工作区的 `.tab-ai/scripts.json`、`package.json` 和 `Makefile`，返回 `{scripts,sources}`，最多 60 项。自定义脚本文件可以写成 `{"scripts":[{"id":"check","name":"检查","command":["npm","run","check"]}]}`，也可直接使用数组。无效条目会跳过。脚本 ID 分别以 `tab-ai:`、`pkg:`、`make:` 开头。

`POST /api/sessions/:id/scripts/run` 只接受 `{"scriptId":"tab-ai:check"}` 这样的请求。服务重新读取工作区配置并按 ID 执行，仅应运行可信工作区中的脚本。脚本以服务进程的系统权限运行，包管理器和 Make 可以执行项目定义的命令。会话已关闭或交由终端接管时返回 400，找不到会话或脚本时返回 404。

执行结果包含 `id`、`name`、`source`、`ok`、`exitCode`、`signal`、`durationMs`、`stdout`、`stderr` 和 `truncated`。超时为 60 秒，两个输出流各保留最多 256 KiB。请检查 `ok` 判断脚本是否成功，非零退出码也会返回 HTTP 200。会话系统事件仅记录脚本 ID、执行结果和耗时。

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

`GET /api/sessions/:id/workspace-document?path=<路径>&stageId=<可选>&eventId=<可选>&reportId=<可选>&basePath=<可选>` 用于检查并读取会话关联文件。工作目录内文件直接允许；位于工作目录之外的文件仅当其为本会话已下载附件、或在指定 `eventId` 消息 / `reportId` 报告 / 已授权 `basePath` 文档中明确引用时才允许访问，且始终拒绝敏感路径与凭证文件（如 `.git`、`.ssh`、`.tab-ai` 非附件文件、`.env*`、`credentials.json`、`token`、`state.sqlite*`、`*.pem`/`*.key` 等）。返回 `kind`（`text`、`image`、`video`、`audio` 或 `download`）、`filename`、`path`、`size`、`mime`、`source`（`workspace`、`session-reference` 或 `attachment`）、`downloadable`，以及文本文件的 `content` 或不可在线预览时的 `reason`。

`GET /api/sessions/:id/workspace-document/raw` 使用相同鉴权、来源校验与防竞态句柄校验，按流式响应返回原文件（上限 200 MB，支持 HTTP `Range`）。仅白名单安全媒体类型（常见图片/视频/音频且不超过 64 MB）在未传 `download=1` 时返回 `inline`，其余文件（含 `.html`、`.zip` 等）一律返回 `application/octet-stream` 与 `Content-Disposition: attachment`，并附加 `X-Content-Type-Options: nosniff` 与 `Content-Security-Policy: default-src 'none'; sandbox`。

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

工作台在首次执行前（或刚重置且尚无新对话证据的空阶段）可向同一路径提交 `{ "action": "switch-draft", "agent": "claude", "stageId": "...", "revision": 0 }`。stageId 取当前阶段，revision 取 settingsRevision，缺省为 0。切换前后都检查绑定和版本，按目标能力自动适配已有 `executionPolicy`，清除旧模型与临时授权，保留任务、会话、初始阶段和子任务。普通 prepare 操作另支持 expectedStageId 和 expectedRevision，用于拒绝其他端已修改的配置。

同一入口还支持 `cancel`、`retry-report`（重新生成失败或事实版交接报告）、`retry-input`、`acknowledge-input`、`resume-queue`、`retry-queue`、`dismiss-queue`，均需 stageId。未知输入不自动重放；retry-input 和 retry-queue 是用户核对后的明确重试。流程见 [Agent 接力](agent-relay.md)。

Agent 接力的 prepare 请求还可携带目标 Agent 支持的 `approvalPolicy`；未指定时按目标 Agent 实测能力自动继承并安全转换已有 `executionPolicy`（`quiet` 降级为 `ask`，不兼容范围/策略向安全兼容方向调整并在预览中标出 `policyAdjustedNote`）；没有此策略时使用目标默认。不继承来源原生临时许可。prepare 也可显式提供目标支持的 executionPolicy（不支持时明确拒绝），与 approvalPolicy 互斥。`GET /api/sessions/:id/relay-models?agent=...` 使用共享探针缓存，同时返回 `models`、`approvalModes`、`executionCapabilities`、`carriedExecutionPolicy`、`policyAdjustedNote` 和 `defaultApprovalPolicy`，供预览选择。relay 响应中的阶段包含轻量的 `inputReceipt` / `reportRead`（均在 transition 下），对话 transcript 返回服务端 `task_report_read` 事件。输入快照的 sending 不代表原生受理；submitted 带 receipt 时才有本版本的受理依据，历史无回执记录不据此推断成功。
