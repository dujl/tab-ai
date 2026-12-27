# 数据模型与持久化

配置 `dataDir` 下的 `state.sqlite` 是框架状态库，使用 SQLite WAL。默认目录 `~/.tab-ai/data`，目录 0700、数据库文件 0600。原生 Agent 的完整上下文仍由其自身存储，框架保存原生 ID 和公开事件，不另造一份原生会话数据库。

## 表与职责

`task_templates_updated` 索引按 `task_templates.updated_at` 降序排列。模板 JSON 包含创建时间 `createdAt` 和修改时间 `updatedAt`。

| 表                      | 职责                                                                                                |
| ----------------------- | --------------------------------------------------------------------------------------------------- |
| `agent_stages`          | 每个 Session 的执行阶段、原生绑定、接力状态与持久消息队列                                           |
| `sessions`              | Session ID、nativeId、目录、Agent、状态、设置与关系，主体为 JSON                                    |
| `bindings`              | Route → 当前 Session；归档节点不因路由相同覆盖当前选择                                              |
| `events`                | 递增 ID、Session、类型、正文、毫秒时间；公开输入/输出、工具、审批、报告索引等                       |
| `events_fts`            | FTS5 外部内容虚拟表，仅索引 `events` 中的用户输入和助手回复，按事件 ID 关联                         |
| `receipts`              | 平台消息去重回执                                                                                    |
| `message_inbox`         | 钉钉原文与接收状态；恢复尚未处理的消息，保留结果未知记录供核对                                      |
| `session_cards`         | 飞书持久会话卡片身份、状态和版本                                                                    |
| `group_messages`        | 已接收群参考，按聊天与权限限定使用                                                                  |
| `group_context_cursors` | Session 已消费群参考的位置                                                                          |
| `task_templates`        | 可复用任务模板，最多 100 条。主键 id、名称 name、完整 JSON data 和最近修改时间 updated_at           |
| `task_records`          | Task ID、root/parent、创建 key、目标、依赖、状态、revision 和结果                                   |
| `task_jobs`             | 持久待执行输入、去重 key、状态及所用报告版本                                                        |
| `topic_updates`         | 关联话题报告的逐级回传队列                                                                          |
| `session_reports`       | 会话版本报告、Task revision、触发来源、状态、授权 scope 与正文                                      |
| `schema_migrations`     | 已应用的数据登记版本与备份信息                                                                      |
| `continuity`            | 按 `kind` 和 `key` 保存机器人与聊天账号的关联、邀请、单项申请、授权、回执、阅读位置、动态与投递状态 |
| `approval_requests`     | 请求身份、执行边界、操作指纹与状态；原生请求按 Session/Stage/Run/请求 ID 唯一                       |
| `approval_evaluations`  | 追加风险、原因、类别、规则版本与指纹                                                                |
| `approval_decisions`    | 每请求唯一的最终决定、来源、策略版本与授权引用                                                      |
| `approval_grants`       | 本轮临时许可、边界、到期时间和撤销状态                                                              |
| `approval_scopes`       | 按授权 ID 绑定轮次、范围摘要、显示说明与最后使用时间，缺少范围的旧许可不复用                        |
| `approval_controls`     | 每会话暂停状态与授权版本                                                                            |
| `approval_notices`      | 提醒渠道、类型、包含请求数、时间与发送状态                                                          |
| `approval_outbox`       | 已落库决定的原生发送/受理/未确认状态；不自动重发                                                    |

表名和建表细节以 `core/store.ts`、`core/agent-stages.ts`、`core/report-store.ts`、`core/task-migration.ts`、`core/approval-store.ts` 为准。JSON 主体便于适配不同原生协议；查询所需身份、父级、状态和时间使用列或表达式索引，不把所有字段拆成独立关系表。

首次启用全文检索时，`events_fts_v1` 在事务内回填已有的 `user` 和 `assistant` 消息。后续由触发器同步新增、修改和删除。优先使用 `trigram`，其次使用 `unicode61`。搜索先筛选候选会话，再按原文计算得分和摘要。SQLite 缺少 FTS5 或分词器无法安全筛选时，直接扫描消息。

## 聊天接续记录

`continuity` 使用 `(kind, key)` 联合主键，`data` 为 JSON，`at` 记录写入时间。有效性按各条记录的到期时间和当前权限判断。以下数据均由服务端写入，操作步骤见[聊天接续指南](chat-takeover.md)。

- `invitation` 保存 24 小时有效的飞书单任务邀请。记录绑定机器人身份、原私聊、发送者、目标会话及任务版本。准备邀请只写入待领取记录和活动，不发送聊天消息。本人确认后，在同一事务内消费邀请、建立或复用 `link`、激活单节点 `grant` 并保存接手回执。撤销未领取邀请不会删除任务。
- `verification` 保存私聊中发起的申请、对照短语、申请状态和 10 分钟有效期。批准后记录选中的会话与授权标识，申请人在原私聊核对后才激活权限。`review` 用于另一有验证权私聊的审批操作。
- `offer` 保存一次查找的调用者、候选顺序、节点版本、选中项、待发草稿和确认回执。确认卡最多有效 5 分钟。`focus` 按当前私聊及话题保存连续对话的目标、授权和执行阶段，15 分钟无输入后失效。退出不会删除会话或停止执行。
- `lark-binding` 按机器人、聊天和话题定位接管入口。每条记录只指向一个任务会话，并引用原私聊授权。群聊另行核对发言人权限。解绑和撤权都会阻止尚未执行的排队输入。
- `group-review`、`lark-topic-menu`、`lark-append` 和 `lark-creating` 分别保存短期群申请、话题选择、追加确认和防重复创建记录。超过有效期后不得据此授权或执行。
- `mobile-root` 在工作台根任务首次建档时保存目录、允许查找的本人入口及其策略版本和限制。`mobile-deny` 记录撤销范围，防止自动发现恢复已收回的权限。这两个存储键沿用历史名称，以保留既有授权和撤销记录。单任务邀请不更改个人目录策略。

## 关系与状态

Task 的 sessionId 指向独立 Session；成功建立后一个 Session 对应一个任务节点。创建中的 Task 可以暂时没有 Session。只交互记录不进入自动调度，启用编排后仍保留 Session/nativeId。

Task.parentId 是验收层级，Session.parentSessionId 是对话关联；根任务的 sourceSessionId 只是入口来源，不能据此跨级验收。Route 由 platform/account/conversation/thread/sender 构成，不能仅凭名称或短 ID 越权定位。

Task 目标完成、Session 空闲/关闭、报告就绪、审批允许是不同状态。报告记录提供方或执行 Agent 的依据，不能代替实际验收。

## 任务记录登记

尚未登记 TaskRecord 的 Session 可直接投影到统一任务目录。首次调用任务工具或新增编排子任务时，框架核对当前绑定、父子关系和授权范围，原地登记关联分支。sessionId、nativeId、目录、用户指令、公开历史及 `session:<id>` 导航键保持不变；登记不会复制对话、执行历史要求或生成初始工作队列。已归档且被替换绑定的节点不参与执行登记。

`tab-ai migrate-tasks` 预览全部 Session 的登记计划，停服备份后使用 `--apply` 批量写入，包括归档节点。回填节点为只交互记录，不自动加入编排调度或父级验收阻塞。迁移持有实例锁，备份后在写事务内核对快照，外部变化会使整批操作中止。

话题报告保存在 Session 和事件中。已明确确认的最终成果映射为任务结果，阶段小结映射为进度，登记时取消待回传队列。未登记节点由 Topics 管理，登记后的编排节点使用任务调度与直接父级验收。原生线程保持不变。

## 事务与恢复

`Store.atomic()` 在最外层使用 `BEGIN IMMEDIATE`，嵌套调用自动建立保存点。回滚到保存点时只丢弃该层的写入和通知。最外层提交后，按顺序发布已提交的事件，并将状态变更合并为一次通知。Session 和对应任务在同一事务中更新，单节点变动只同步相关祖先与必要子树。

`new Store(directory)` 默认执行恢复。工具和测试可用 `new Store(directory, { recover: false })` 推迟恢复，按需调用 `store.recover()`。恢复在同一事务内处理会话、执行阶段、用量、审批、任务队列、收件箱、话题回传和报告。重复调用不会重放中断的操作。推迟恢复时仍会初始化表、索引和阶段元数据，线上只读检查请使用 API 或 `DatabaseSync` 的 readOnly 模式。

新任务的 `task_jobs.data` 用 `kind` 记录工作类型，回传给父任务的 `delivery` 记录子任务 ID、回传类型和版本。旧记录缺少这些字段时，调度器从已有元数据和去重键推断，无需迁移。

活的审批 Promise 和授权实例在内存中；事件保存审计，重启不将旧批准恢复为有效请求。凭证、Dashboard token、附件、向导草稿和平台轮询/引用恢复文件位于数据目录文件中，备份需一并保护。详见 [运行维护](operations.md)。

## 原生 Token 统计

`events.type=usage` 保存本次原始归一化采样（不混入旧分项）、runId、原生会话 ID 和事件时间，作为历史记录；`sessions.data.tokenUsage` 保存当前原生会话的最新快照（nativeId、at、value）。同一次原生累计快照按覆盖处理，不相加；缓存读取包含在输入中、reasoning 包含在输出中，避免重复统计。不同 Agent 的累计范围通过 totalScope 区分；缺失不当作零。

`events.type=compaction` 可附本次操作 tokens.nativeId/before/after；`sessions.data.lastCompactionTokens` 保存最近已确认压缩的对比，`contextUsageInvalidated` 标识压缩后或中止后旧占用已失效。读取时校验当前 Agent/nativeId；重置任务上下文前会将当前原生上下文已确认累计归档至 `sessions.data.archivedTokenUsage`（记录重置次数、压缩次数与归档消耗），再清空当前原生快照与 `tokenLedger`，使“当前会话”从新上下文重新计起而“本任务累计”保留跨重置总消耗。统计使用 JSON 字段保存；没有可靠原生 ID 的 usage 事件不能作为当前样本；Codex 和 TRAE CLI 可按当前 Agent/nativeId 只读补查各自原生历史，作为展示覆盖层，不回填会话或改变更新时间，确实缺失时才等待新上报。各自目录及读取边界见 [原生历史统计读取](management-cards.md#原生历史统计读取)。

`usage_runs` 按 `(session_id, run_id)` 保存逐轮/压缩用量、轮初基线、状态、来源和完整性；`usage_samples` 按 `(session_id, run_id, sample_id)` 覆盖消息采样，重复事件不会重复累计。`sessions.data.tokenLedger` 保存会话摘要、原生累计及分段信息、已采集计数和当前轮次。采样、轮次摘要、会话摘要及 usage 事件在同一事务内写入。重启把未完成用量轮次标记为中断和部分统计，不重放执行；读列表和用量接口不更新会话时间。上下文、最近调用和累计分别保留采样时间。

## Agent 接力与统一报告

Session 的 currentStageId 指向当前执行阶段，agent/nativeId 是当前投影。`agent_stages` 保存 Agent、nativeId、设置、来源阶段、输入报告及轻量接力状态，`request_key` 保证同一请求幂等；部分唯一索引限制每个 Session 最多一个 active 和 preparing 阶段。阶段激活、旧阶段结束、Session 和 Task 当前 Agent 的更新在同一 SQLite 事务中完成。没有独立 handoff 表，报告内容复用 `session_reports`，用途写入报告 JSON。

首次登记已有会话前保存 0600 SQLite 备份；登记不更新会话时间、原生 ID 或绑定，也不给旧事件虚构阶段。events.stage_id 和用量轮次 stageId 关联新记录。提交未知和处理中的消息不在重启后自动重放。操作流程与恢复方式见 [Agent 接力](agent-relay.md)。

## 审批持久化边界

首次为已有状态库增加审批表前生成权限为 0600 的 SQLite 备份，随后增量建表和索引，不重建会话。请求完整参数只用于内存评估，新增审批表保留身份、摘要指纹和风险依据。既有审批详情与工具事件仍按原存储规则保留。

决定和 outbox 在同一 SQLite 事务写入；请求 ID 的唯一约束防止 Web/IM/自动路径重复决定。SQLite 提交不能证明原生进程收包；只有可关联的原生回执或工具事件才标记受理，工具成功另存。进程启动将未决请求标记 interrupted、未确认决定标记 native_unconfirmed，并撤销有效类别许可，不恢复旧 Promise、不重发许可、不重跑命令。原生回复不具备幂等/查询协议时，outbox 仅作状态审计。
