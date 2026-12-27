# Agent 接力与统一任务报告

同一任务由不同 Agent 接续时，Task、逻辑 Session、父子关系、工作目录及 Web/IM 入口保持不变。每次接力创建新的执行阶段；即使再次选择之前使用过的 Agent，也建立新的原生上下文，不恢复旧阶段继续执行。

例如：Codex 阶段 A → Claude Code 阶段 B → Codex 阶段 C。三个阶段分别记录自己的 nativeId。C 接收截至 B 的最新任务报告，不使用 A 的旧 nativeId。

## 使用入口

在 Dashboard 的任务页或对话工具栏选择“Agent 接力”。选择目标 Agent、目标能力目录中的模型与思考深度，选择目标审批策略、填写可选的接续要求，再生成预览。默认选择「确认接力后等待输入」。确认成功后，面板会关闭并返回原任务的输入框，提示已切换到哪位 Agent。发送下一条消息时会附上交接资料。如果希望直接执行，请在生成预览前勾选「报告确认后立即继续任务」。模型目录读取用于检查目标能力，不会启动业务轮次。

IM 中发送 `/tab relay`。飞书管理菜单的“更多操作”包含接力入口；其他通道通过“持续任务与终端”进入。不支持卡片的通道使用同一后台命令与文字状态。

```text
/tab relay
/tab relay choose
/tab relay prepare claude
/tab relay prepare agy continue {"approvalPolicy":"auto"}
/tab relay prepare opencode continue {"model":"目标模型ID","provider":"目标Provider"}
/tab relay confirm <阶段ID>
/tab relay confirm <阶段ID> accept-facts
/tab relay cancel <阶段ID>
```

`continue` 表示确认后继续业务任务，不表示无需预览确认。事实版报告需要用户明确接受资料缺失与未验证内容。正在执行、等待审批、压缩、下载附件、等待初始化、交给原生终端或已有待执行任务输入时不能接力；不会停止其他节点。暂停的编排任务可先交接后等待，执行需要明确恢复任务。

## 报告屏障与执行阶段

1. 生成预览时新增 preparing 阶段，原阶段仍是当前执行者。
2. 报告在现有 SessionReports 服务中异步生成。报告未 ready 时，目标 Agent 不执行任务。
3. 确认时核对记录范围、目录、设置、任务要求与当前绑定。预览后新增业务记录或配置发生变化，必须取消并重新准备。
4. 激活期间的新消息进入有界持久队列；当前 Agent、Session 当前阶段与 Task 的 Agent 在同一事务更新。
5. 原生上下文延迟到首次执行创建，界面显示等待首次启动；激活完成不等于原生上下文已经建立。
6. 首轮实际输入带来源阶段、报告版本、短摘要和完整报告读取入口。Agent 通过 `task_report_read` 读取同一授权 Session 的报告全文；摘要提交不等于全文已读取。

交接输入只在新阶段首次提交，后续轮次使用该阶段的原生上下文。实际输入快照进入 Web 历史，与用户消息、公开输出和工具记录共同展示。对话按阶段标注，可选择只查看某个执行阶段；历史未登记的事件仅在全部范围显示，不猜测归属。旧阶段的迟到回调不能改写新阶段的原生 ID、用量或输出，旧待办保留为历史上下文。

## 一个报告，多种用途

关闭总结、主动阶段总结和 Agent 接力共用 `session_reports`，不另建 handoff 报告表。报告保留任务状态、产物、规格或研究口径、验证依据、风险、剩余工作、下一步和有来源的经验。来源阶段、证据范围、有效指令和上一版报告用于接续；长历史截断时保留资料限制，不编造未采集内容。

相同任务快照已有已生成（`generated`）的 ready 报告时可以复用。若报告生成失败或因总结服务不可用降级为事实版（`recorded_facts`），可在预览面板或 `/tab relay retry-report <阶段ID>` 触发重新生成，不会卡死在同一失败快照上。生成来源不改写，用途记录另行关联关闭或目标阶段。报告正文、投递通知和原生输入提交是不同状态，不把聊天通知成功当成模型已收到。

摘要直接显示上限由 `handoffInlineLimit` 控制（跨任务/通知默认 50 个 Unicode 字符；同任务直连 Agent 接力在未显式配置时默认内联最多 1,500 字符结构化摘要，含主要产物、遗留事项与下一步），完整内容可在报告文档中查看。Agent 可按需调用 `task_report_read`（Pi 中为 `mcp__tab_ai_tasks__task_report_read`）读取完整规格、验证与经验。

接力报告不自动回传为最终交付、不唤醒父任务，也不放行下游依赖。关闭会话不代表目标完成。下游仍需上游验收完成及对应版本报告，TaskJob 固定所使用的报告版本。

## 持久化与用量

`agent_stages` 每行保存一个执行阶段及其轻量接力状态：Agent、nativeId、设置、来源阶段、输入报告、幂等 key、快照指纹和队列。Session 的 currentStageId 指向当前阶段，agent/nativeId 是当前投影。不单独增加 agent_handoffs 表。

新事件和用量轮次关联 stageId；旧事件没有可靠归属时留空，不按时间猜测。任务累计用量保留跨阶段消耗；当前上下文只使用当前原生会话的数据，接力次数与重置次数分别记录。切换会清除旧阶段的模型缓存、原生指令快照与自动允许策略，目标阶段使用自己的能力和审批模式。

旧阶段审批授权在接力时清除，预览会展示目标策略。若源会话设置了可移植 `executionPolicy` 且切换时未显式覆盖，框架会按目标 Agent 实测能力自动转换：免审批（`quiet`）绝不自动延续给新阶段，不兼容的策略或沙箱范围会向更安全/兼容的方向自动调整（如 `workspace` 调整为 `inherit`、`risk` 在 Pi 上调整为 `ask`），并在预览中明确提示调整说明；若用户显式指定了目标 Agent 不支持的策略，则明确拒绝并保留原绑定。未设置 `executionPolicy` 时，Codex/TRAE CLI 按框架默认使用 `on-request`；Claude Code、OpenCode、Antigravity CLI 沿用各自原生默认配置；Pi 使用执行前单次审批。新阶段需要调整授权时使用本会话的审批策略入口。

尚未产生原生上下文与历史记录的初始草稿或刚重置的空阶段，可直接即时切换 Agent（`switch-draft`）并自动适配策略，无需等待交接报告。

首次登记已有数据前，在数据目录的 backups 中创建权限 0600 的 SQLite 快照。登记保持现有 Session/nativeId、聊天绑定与会话更新时间，不重放任务。阶段属于内部执行历史，不新增任务树节点。

已有任务节点重置继续保留逻辑 Session，并开始新的原生上下文阶段，不注入上一阶段的接力报告。尚未登记为任务的独立会话仍保留其既有重置行为；历史重置产生的 Session ID 不追改。关闭后重新打开会保留现有恢复语义，并单独登记后续阶段。

## 失败与人工核对

报告未就绪、预览过期或激活前失败，原绑定保持不变。激活后的执行失败保留新阶段，不自动退回旧 Agent，也不重放可能已生效的业务操作。

输入快照区分 prepared（已准备）、sending（发送中）与 submitted（已有受理证据）。创建 nativeId、SDK 初始化和发送前回调不作为受理依据：Codex/TRAE CLI 使用 turn/start 响应，AGY 使用本轮有效提示事件或提示响应，Claude Code 使用本轮公开输出、结果或工具请求，OpenCode 使用本轮首个 SSE 事件或消息响应，Pi 使用原生 prompt 受理响应。发送前的确定性预检失败（如策略/沙箱未确认、模型目录不匹配）不会误将阶段锁死为 `unconfirmed`。同一授权执行轮成功调用框架报告读取接口也能提供该轮已开始处理的证据。受理后业务失败保留受理事实，不等同于任务成功。

执行阶段的 inputReceipt 保存 runId、nativeId、可用的 nativeTurnId、证据类型、事件与时间。历史 submitted 记录没有回执时明确标为未验证，不回填猜测。原生输入缺少受理证据，或发送期间服务重启，会显示 unconfirmed，后续执行被阻止。AGY 会从该 ACP 进程的私有日志中识别本轮原生模型初始化等确定失败，并立即终止等待、返回分类后的原因；临时日志仅供本进程诊断、权限为 0600，退出后清理，不将原文或凭证发送给用户。不能确定原因时不猜测。AGY 在默认 90 秒内没有任何本轮处理证据时，会终止等待并提示检查模型、登录与网络；可通过 `agents.agy.inputAcceptanceTimeoutMs` 调整。收到本轮有效事件后不再使用首次受理计时器，后续仍受单轮时限约束。核对原生历史后，明确选择已收到或允许下一轮重试：

```text
/tab relay acknowledge-input <阶段ID>
/tab relay retry-input <阶段ID>
```

队列中的 processing 记录在重启后变为 unconfirmed，不自动重放。可在网页查看原文并处理，或使用：

```text
/tab relay resume-queue <阶段ID>
/tab relay retry-queue <阶段ID>
/tab relay dismiss-queue <阶段ID>
```

resume-queue 只恢复尚未执行的消息；retry-queue 是用户核对后允许重试未知消息，可能重复操作。dismiss-queue 明确放弃队列。恢复目的地是本 Session 当前 Agent，不会跨聊天重定向；原权限和绑定仍需有效。

接口见 [API](api.md)，持久化职责见 [数据库](database.md)，相关验证见 [测试](testing.md)。

## 报告读取回执

框架在当前授权执行轮的 task_report_read 成功读取 ready 报告后记录 task_report_read 事件，包含读取方阶段、runId、nativeId、报告 ID / 版本与来源阶段。当前接力报告的最新回执同时保存在 transition.reportRead，Web 阶段面板和对话历史可查看；IM 的接力状态也显示回执。没有就绪正文、无权读取、过期执行轮及用户在网页预览文档均不记为 Agent 读取。回执表示服务端已向当前调用提供报告全文，不能证明传输末端接收或模型理解。
