# 会话执行策略

一个 Session 的执行策略由审批方式和执行范围组成。Dashboard 和当前 IM 修改同一份配置；只影响当前会话，不共享原生临时许可，不写入 Agent 全局或项目设置。

## 设置入口

Dashboard 选择任务，在 **审批与执行 → 审批策略** 或对话工具栏打开 **审批策略**。点击 **读取 / 刷新 Agent 能力**，选择执行策略和执行范围，保存。已有设置在能力读取前仍显示已保存值，不会因打开页面而改回默认。

飞书聊天输入 `/tab menu`，在本会话设置首屏点击 **执行与审批**，也可直接输入 `/tab approval execution-menu`。进入时自动读取当前 Agent 能力，先选策略，再选执行范围，点击范围后保存；读取失败时保留原配置，提供刷新和现有审批设置入口。

飞书工具审批卡片提供 **调整会话策略**，仅原会话发起人可点击，打开设置不会批准当前请求，也不会启动 Agent。当前轮在执行或待审批时可以查看并提交策略，变更会排队；终端接管时需交回后才能提交。已结束或过期卡片不能继续导航。企微保留四个常用按钮，通过 **更多本会话 → 工具与待办 → 执行与审批** 进入；完整选项见“查看全文”。其他渠道使用现有管理按钮或完整文字菜单，未提供快捷按钮的模板可输入上述命令。**执行与审批 → 更多审批设置**（`/tab approval`）用于查看原生细项及清除临时授权。

| 策略             | 行为                                                                                 |
| ---------------- | ------------------------------------------------------------------------------------ |
| 沿用原生配置     | 不覆盖原生审批或执行范围                                                             |
| 按需人工确认     | 原生按需提出权限请求，由用户处理；不是所有工具每次必问                               |
| 框架风险分级自动 | 对接管请求进行风险评估，明确低/中风险自动处理，高风险及信息不足需人工确认            |
| 原生自动审查     | 使用原生提供的自动模式；可能批准或拒绝，不保证高风险转人工                           |
| 免审批执行       | 关闭常规工具询问，执行范围单独选择；组织规则、禁止规则和需要用户输入的交互仍可能生效 |

执行范围按能力提供：沿用原生、原生只读、原生工作区写入、原生终端沙箱、关闭原生沙箱。**免审批不等于关闭沙箱**。例如 Codex `never + workspace-write` 不通过询问提升权限；`never + danger-full-access` 同时关闭原生审批和沙箱。宿主外层容器或系统隔离仍独立生效。

框架只能处理适配器实际接管的请求。选择免审批后，原生可能不再发出权限请求，框架不宣称仍能保证高风险必经人工。原生自动审查与框架风险分级是不同的决策入口，不能叠加解释为双重人工审批。

## Agent 能力映射

| Agent             | 审批与执行范围                                                                | 核验                                                                       |
| ----------------- | ----------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Codex / TRAE CLI  | app-server 审批策略、审查者和 sandbox 参数；分别探测各自当前 Schema           | 提交任务前核对原生返回的策略、审查者和显式沙箱，不一致则停止               |
| Claude Code       | SDK default / bypassPermissions；跳过审批显式启用 SDK 选项；Bash 沙箱单独配置 | 核对初始化权限模式；SDK 未返回完整沙箱状态时显示未上报                     |
| AGY               | ACP 原生模式；支持时使用跳过权限参数；终端沙箱独立设置                        | 读取 ACP help 与会话选项；模式可核对时核对，启动参数不冒充完整原生权限回执 |
| OpenCode V1       | 本会话原生服务进程的 permission 配置，ask / allow                             | 提交输入前读取 /config；不提供操作系统沙箱开关                             |
| OpenCode 其他版本 | 当前 Server 适配器使用 V1 协议，未适配版本仅提供沿用                          | 不将 V1 配置字段套到 V2，不静默扩大权限                                    |

Claude 的原生 auto 模式受模型、账户和组织策略影响，未完成可用性核验时不展示。AGY 的 auto 由其原生语义定义。能力发现不会运行用户任务，也不会继承任务的免审批参数。

## 保存、生效与接力

会话正在执行或等待本轮审批时，可以提交新策略。系统回复“已排队”，保留当前轮次和所有已有审批；无需中断任务或猜测轮次结束时刻。同一会话在忙时重复提交，以最后一条为准。轮次结束后，服务端核验能力并保存新策略，之后才派发下一轮工作；应用成功或失败会在原会话提示。重启不会丢弃排队记录，未应用的策略在该会话下一轮运行前核验。会话已关闭、原生终端占用、维护或接力时仍须先恢复相应状态。

修改策略不重置上下文：任务、逻辑 Session、阶段及 nativeId 保持不变；下一轮使用同一个原生会话恢复。需要重建的是本机执行器进程。原生未确认配置时返回失败，不自动回退到更宽权限。

Agent 接力传递可移植的执行策略，重新核验目标 Agent 的能力，记录到目标阶段。目标不支持原范围时保留原绑定并返回错误；可显式选择目标的原生策略，或通过 API 指定受支持的替代执行策略。接力本身依旧创建新原生上下文，不能把“修改策略”和“更换 Agent”混淆。

关闭、重置、接力和工作区变更撤销临时许可，结构化策略作为会话偏好保存；接力后重新适配，不共享原生许可。历史会话没有 executionPolicy 时保持现有审批行为，不进行权限扩大式回填。

TabAI 新建 TRAE CLI 会话默认使用 **免审批执行 + 原生工作区写入沙箱**（`quiet` + `workspace`），仍按原生回执核验执行范围；不会因执行失败提升权限。实例可以通过 `agents.traecli.defaultExecutionPolicy` 指定其他可支持的组合，或设为 `null` 保留按需确认。仅新建 TRAE CLI 会话使用该默认值，不修改其它 Agent、已有会话或 TRAE CLI 原生配置。

## API 与审计

`GET /api/sessions/:id/approval-policy` 返回当前 executionPolicy、可读标签、executionPlan、最近原生回执和配置版本。普通 GET 不启动能力探测；`?refresh=1` 显式读取能力。能力未知与原生尚未上报时明确显示未知。

```json
{
  "executionPolicy": {
    "version": 1,
    "preset": "quiet",
    "boundary": "workspace"
  },
  "revision": "使用上一次 GET 返回的 revision"
}
```

POST 到同一地址提交。响应带 `pendingExecutionPolicy` 时表示已排队；`executionPolicy` 在成功应用前仍是当前策略。Dashboard 会刷新排队结果，也可通过 `executionPolicyQueueResult` 查看成功、失败或被更新的审批设置替换。preset 为 inherit / ask / risk / native-auto / quiet；boundary 为 inherit / read-only / workspace / sandbox / unrestricted。仅可选择该 Agent 支持的组合，inherit 策略只配 inherit 范围。不能与 mode、frameworkMode 或 revoke 混合提交。查询和修改都需要 Dashboard 认证。

```text
/tab approval execution-menu
/tab approval execution-options
/tab approval execution ask workspace
/tab approval execution quiet workspace
/tab approval execution quiet unrestricted
/tab approval execution inherit inherit
```

命令使用同一个服务端校验和保存路径。配置记录存入 sessions 的 JSON 和当前 agent_stages 的 JSON，无需重建数据库。system 审计事件 execution_policy_changed 保存策略版本与脱敏映射计划；execution_policy_receipt 保存原生报告与核验级别。启动配置、原生上报和工具执行成功是不同的事实，不相互推定。

更多授权范围及执行记录见[审批策略](session-approvals.md)和[执行记录](execution-records.md)。
