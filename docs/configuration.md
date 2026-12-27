# 安装、配置与升级

完整的源码/安装包选择、首次任务和独立实例步骤见 [安装指南](installation.md)。本页侧重配置字段与生效范围。

配置中的 Agent 必须由实际启动的 tab-ai 构建支持。TRAE CLI、Antigravity CLI 和 Pi 对接包含在准备发布的 0.4.0 中，公共 npm 的旧版 0.3.0 不支持；先按 [安装来源](installation.md#选择安装方式) 确认构建，再设置 `defaultAgent`。

## 1. 安装和启动

需要 Node.js 22.16+，以及你准备使用的原生 Agent 运行时和登录状态。tab-ai 自己不提供模型额度或模型账户登录代理。

```bash
cd /path/to/tab-ai
npm ci
npm run build
npm link --ignore-scripts
tab-ai init
tab-ai doctor
tab-ai serve
```

首次 `init` 会探测可用 Agent、确认工作目录并询问是否接入机器人。只初始化本机配置：`tab-ai init --local`。初始化和向导不会自动留下持续运行的 Bot 接收服务；`serve` 在前台运行，适合放在服务管理器中，不要求显示器，也不依赖 tmux。

在另一个终端执行：

```bash
tab-ai dashboard
```

复制输出的本地链接打开工作台。未执行 `npm link` 时，将 `tab-ai` 替换为 `npm start --`。进入接入向导使用 `tab-ai dashboard --setup`。

`dashboard` 只输出当前配置数据目录中的登录链接，服务仍需由 `serve` 启动。排查不同实例时，确认两条命令使用同一个配置路径、数据目录和端口。

## 2. 配置文件选择

不指定 `-c` 时使用 `~/.tab-ai/config.json`；首次运行 `tab-ai init` 或 `tab-ai serve` 会在该目录创建配置。已有配置不会被覆盖。可以显式指定：

```bash
tab-ai -c /path/to/config.json serve
```

默认数据目录为 `~/.tab-ai/data`，与从哪个工作目录启动无关。显式 `dataDir` 始终优先，可写绝对路径、`~/` 或相对配置文件目录的路径。

配置中的相对路径以配置文件所在目录为基准。不要把凭证写进工作任务或公开示例文件。

### 工作区可用性和热更新

全局 `defaultWorkspace` 必须是有效别名，指向已存在的目录。渠道的 `defaultWorkspace` 也必须能解析为可用目录。其他别名遇到 `ENOENT` 或 `ENOTDIR` 时，加载程序会告警并将展开后的路径列入只读的 `unavailableWorkspaces`。它不会删除配置文件中的记录，其他目录和 `serve`、`doctor`、`db` 仍可用。不要将诊断字段写回 JSON。权限错误仍会阻止加载。

通过 [POST /api/config/runtime](api.md#健康探针和运行配置) 可立即更新 `workspaces`、`defaultWorkspace`、`defaultAgent`、`turnTimeoutMs` 和 `maxConcurrentRuns`。提交工作区时提供完整映射，保留仍需使用的离线别名及原路径。新增或修改的目录必须已存在。恢复挂载后可重新提交映射或重启服务以重新检查。引用别名的渠道会同步更新默认路径。已有会话保留原目录和 Agent，正在执行的轮次沿用原超时。未指定 `topicRouterAgent` 时，后续路由跟随默认 Agent，OpenCode 回退到 Codex。

已有配置中显式设置的 `"maxConcurrentRuns": 4` 仍会限制为 4 个并发运行。通过运行配置 API 提交 `{"maxConcurrentRuns": null}` 可立即解除限制。调高或解除上限会立即重新调度排队工作。调低上限不会中断正在执行的轮次，运行数降至新上限以下后才会启动新工作。

## 3. 核心配置

```json
{
  "dataDir": "data",
  "port": 4317,
  "defaultAgent": "codex",
  "topicRouterAgent": "codex",
  "defaultWorkspace": "default",
  "workspaces": { "default": "/Users/me/workspace/project" },
  "maxConcurrentRuns": null,
  "turnTimeoutMs": 14400000,
  "turnIdleTimeoutMs": 1800000,
  "turnUnconfirmedTimeoutMs": 300000,
  "interactionTimeoutMs": 600000,
  "agents": {
    "codex": { "command": "codex" },
    "claude": {},
    "opencode": { "command": "opencode" },
    "traecli": { "command": "traecli" },
    "agy": { "command": "agy" },
    "pi": { "command": "pi" }
  },
  "channels": []
}
```

| 字段                                    | 含义与影响                                                                                                                      |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------- |
| `dataDir`                               | SQLite、访问令牌、渠道凭证、附件和向导草稿所在地                                                                                |
| `port`                                  | 本机 HTTP 端口；默认监听 `127.0.0.1`，局域网需显式配置                                                                          |
| `defaultAgent`                          | 新会话未指定时使用 codex、traecli、agy、claude、opencode 或 pi；不替换旧会话后端                                                |
| `topicRouterAgent`                      | 独立意图识别及报告生成后端，可选 codex/traecli/agy/claude/pi；不复用工作 session                                                |
| `topicRouterModel`                      | 可选；指定分类与报告生成后端使用的模型名称，留空则沿用原生默认模型                                                              |
| `defaultWorkspace`                      | `workspaces` 中的默认别名                                                                                                       |
| `workspaces`                            | 目录别名映射；会话也可显式使用本机存在的绝对目录                                                                                |
| `defaultInstructions`                   | 可选的默认附加指令；普通会话未配置时沿用原生指令                                                                                |
| `handoffInlineLimit`                    | 子任务摘要直接显示的字数上限，默认 50；1～1000，按 Unicode 字符计数；超过时显示精简摘要与交接文档入口                           |
| `maxConcurrentRuns`                     | 省略或设为 `null`（默认）时不限并发。正整数指定普通会话、任务调度和压缩共用的并发上限                                           |
| `turnTimeoutMs`                         | 单轮总时长上限，默认 4 小时；有活动也不会延长，包含工具执行和等待用户输入                                                       |
| `turnIdleTimeoutMs`                     | 连续无原生进展时允许手动延长到的上限，默认从最后一次活动算起 30 分钟                                                            |
| `turnUnconfirmedTimeoutMs`              | 没有新进展且未主动延长等待时的中断阈值，默认 5 分钟，受无活动上限及总时长限制                                                   |
| `agents.agy.inputAcceptanceTimeoutMs`   | AGY 首次受理等待上限，默认 90000 毫秒；范围 1000–1800000。没有本轮处理证据时报告未确认，不自动重试                              |
| `agents.traecli.defaultExecutionPolicy` | 新建 TRAE CLI 会话默认常规操作自动批准，使用「工作区内可写」。设为 `null` 保留每次申请都问我。见[执行策略](execution-policy.md) |
| `agents.codex.defaultExecutionPolicy`   | 新建 Codex 会话默认常规操作自动批准，使用「工作区内可写」。设为 `null` 保留每次申请都问我。只影响新会话                         |
| `agents.pi.runAs`                       | 可选。Linux 上将 Pi 切换到指定的低权限 UID/GID，沿用该账号的 Pi 登录和文件权限。参见 [Pi 运行配置](pi.md#使用低权限账号运行-pi) |
| `interactionTimeoutMs`                  | 原生问题/审批等待时间，默认 10 分钟；超时不自动批准                                                                             |
| `agents.*.command`                      | 原生可执行文件路径；Claude 未指定时可使用 SDK 自带运行时                                                                        |

渠道字段参见[配置示例](../tab-ai.config.example.json)。向导生成的配置通常无需手写。企微 channel 可选 `contextGroups` 指定允许用官方 CLI 补读近期群消息的白名单；省略时关闭，需要同一机器人独立授权，详见[企微群聊补读](wechat-wecom.md#企微群聊近期消息补读可选)。

### 执行超时

默认连续 1 分钟无新进展，工作台和对应聊天将提示「进展未确认」。默认连续 5 分钟无新进展自动中断等待。静默上限不足 3 分钟时提前至该窗口的三分之一提醒，不满 3 秒时直接使用超时。已知工具会长时间静默时，可在工作台选择延长这一次等待。延长后仍受 `turnIdleTimeoutMs` 和单轮总时长限制。若希望始终等待到无活动上限，可将 `turnUnconfirmedTimeoutMs` 设为与该上限相同的值。

回复、输出片段、工具状态或输出变化、计划及用量变化等原生事件会重置静默窗口。网页刷新、进程存活、相同的用量或工具状态不会延期。原生输出片段不会额外保存思考内容。进程仍在或工具尚未返回结果，都无法证明远端操作在推进。

同步等待审批或问题答复时，暂停无活动计时，改由 `interactionTimeoutMs` 控制等待；答复后重新给予完整的无活动窗口。总时长上限不暂停。AGY 首次受理等待还受 `agents.agy.inputAcceptanceTimeoutMs` 控制。原生压缩继续使用 `turnTimeoutMs` 作为固定最长等待时间，不使用普通执行轮的无活动判断。

已有配置中显式设置的 `turnTimeoutMs` 原值继续生效。例如写有 `1800000` 时，仍会在单轮总计 30 分钟后中断；长任务可将它改为 `14400000`（4 小时），同时保留 `turnIdleTimeoutMs: 1800000`（30 分钟）。上述超时字段均以毫秒为单位，最小 1000；手工修改文件后在空闲时重启服务生效。通过运行配置 API 修改的 `turnTimeoutMs` 从后续轮次生效。

超时会保留已保存的对话、原生 ID 和成果，工具及执行轮标记为中断，并在 `turn_timeout` 事件记录执行轮 ID、类型（`idle` / `total`）、阈值、已运行时间及最后活动时间。用户收到具体原因；未确认的工具结果需先核对，不自动重跑原请求。详情恢复见[故障排查](troubleshooting.md#执行超时)。

### 审批提醒和授权试点

`approvalBatchMs` 控制普通审批通知的合并窗口，默认 2000 毫秒，设为 0 关闭。省略 `approvalReuse` 时，符合条件的请求提供本轮或本会话授权选项，仍需用户明确选择。配置该对象后，`percent` 默认 0，只有符合 Agent、类别和会话比例的请求才展示和匹配框架授权，其余符合条件的请求仅记录候选。工作区外的目录授权使用独立类别 `directory-read` 和 `directory-edit`。仅配置 `workspace-read` 或 `workspace-edit` 不会同时开放目录外复用。以下示例向约 5% 的 Codex 会话开放普通读取授权选项，其他候选仅做观察。

```json
{
  "approvalBatchMs": 2000,
  "approvalReuse": { "agents": ["codex"], "categories": ["workspace-read"], "percent": 5 }
}
```

比例为 0 到 100 的整数，按会话 ID 稳定分组。类别支持 `workspace-read`、`workspace-edit`、`directory-read`、`directory-edit`、`project-test`、`process-inspection`、`local-inspection` 和 `bounded-commands`。未指定 Agent 或类别时不限制相应维度。该开关只管框架授权复用，分级规则及原生策略独立生效。隔离测试需另行配置 `isolatedTests`，详见[本会话审批](session-approvals.md)。

## 4. 模型与登录

先在运行服务的同一系统用户下登录 Codex、TRAE CLI、Antigravity CLI、Claude Code 或 OpenCode。保留原生 HOME 和原生配置；tab-ai 不把一种 Agent 的认证转换成另一种。TRAE CLI 使用 `agents.traecli.command` 指定命令，默认 `traecli`；完整运行步骤见 [TRAE CLI 接入](traecli.md)。Antigravity CLI 使用 `agents.agy.command` 指定命令，默认 `agy`；详见 [Antigravity CLI 接入](agy.md)。

模型默认从原生配置读取。要只修改一个 session，在飞书会话卡片或 Dashboard 的“模型 / 思考”面板读取该 Agent 提供的列表并保存。原生配置、项目指令和模型覆盖的详细行为见[会话手册](sessions-guide.md)。

`.env.example` 只是模板，程序不自动读取 `.env`。可在启动服务的环境中导出对应变量；向导也可以把凭证保存到数据目录内受文件权限保护的 `credentials.json`。

## 5. 配置与数据位置

配置在 `~/.tab-ai/config.json`，数据在 `~/.tab-ai/data`（SQLite、访问令牌、渠道凭证、附件、向导草稿）。目录权限 0700、文件 0600；`-c` 可指向其他配置文件。

- 聊天管理命令统一使用 `/tab`；子命令及权限边界见会话使用手册。
- 机器人在平台上的应用名与历史聊天内容不会因本地改名被远程改写；新建机器人使用 `tab-ai-botN`。
- Dashboard 的 BOT 显示名称是本机标签，不等于平台应用名。

已启动的原生 session 仍依赖原来的工作目录。移动工程目录时需要同步更新配置的 `workspaces` 与已有会话的 `workspace`，并确认原生 Agent 仍能恢复对应 thread；只改配置不会自动迁移原生历史的 cwd。

## Dashboard 局域网地址

可选 `dashboardLanHost` 为本机的私有 IPv4 地址，例如 `192.168.1.10`。配置后服务允许该 Host / Origin 与本机地址，仍要求访问令牌；未配置时继续只监听本机。`tab-ai dashboard` 输出配置的局域网登录链接。本机 CLI 仍通过回环地址工作，不将 bearer 写入配置或网页静态文件。

品牌约定见 [tab-ai 命名](branding.md)。
