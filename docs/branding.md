# tab-ai 命名与视觉识别

Every task evolves. Any agent runs it (Codex, OpenCode, Claude Code…); any bot drives it (Feishu, WeCom, DingTalk, WeChat…).

**TAB = Task · Agent · Bot**。Agent 和 Bot 是两个独立的能力维度；每个任务可拆成子任务，每个节点有独立的 Agent session，由 Web 与当前 IM 入口共同推进。slogan 中列举的平台是产品定位；各平台的具体能力仍以连接器和权限说明为准。

## 统一入口

- 主命令 `tab-ai`，配置 `~/.tab-ai/config.json`，数据目录 `~/.tab-ai/data`，示例 `tab-ai.config.example.json`。
- 环境变量与向导生成的凭证引用使用 `TAB_AI_` 前缀。
- 任务 MCP 服务名 `tab_ai_tasks`，对 Agent 暴露 `task_create` / `task_report` / `task_review` 等工具。
- 新建机器人默认名称 `tab-ai-botN`。
- `/tab` 是与品牌对应的聊天管理命令前缀，例如 `/tab menu`、`/tab status`、`/tab new`。菜单、卡片、配对指令和帮助统一使用 `/tab`。命令参数和普通聊天原文不改写。

## 图标与界面

标志把 Task、Agent 和 Bot 连成一个闭环。蓝紫色底上，顶部的白色勾选框代表任务，左下的淡紫圆环代表执行任务的 Agent，右下的浅蓝对话框代表收发消息的 Bot。三个角各有一种轮廓，粗线把它们连成一个整体。即使缩成小图标，也能看出三者的连接。

![图标从左到右为 16、24、32、44、64、96 像素，其中 44 和 96 像素展示圆形头像](assets/brand-sizes.png)

方形图标用于网页和快捷方式，圆形头像用于聊天入口。主体保持居中，按平台要求裁切外缘，不往图标里叠平台标志、角色名或状态点。不同的 Bot 通过平台、名称和会话范围区分。

源文件 `src/web/public/tab-ai.png` 是 512 × 512 的 PNG。构建后同一文件位于 `dist/web/public/tab-ai.png`。浏览器标签页、Dashboard、接入向导和头像下载使用同一份图片。页面的浅色、深色和状态颜色由 `src/web/public/style.css` 集中定义。顶栏采用深靛蓝，主要操作和选中项使用蓝紫色，灰白底用于区分导航和任务正文。审批和阻塞状态使用琥珀色，另配文字说明。

## 机器人头像

- 飞书 / Lark 扫码新建应用时，通过 [官方 Node SDK 的应用预设](https://github.com/larksuite/node-sdk/blob/main/README.zh.md#一键创建应用) 传入 `appPreset.avatar`。默认地址是 `https://raw.githubusercontent.com/dujl/tab-ai/main/src/web/public/tab-ai.png`。图标发布到该分支且创建页能访问该地址后，预填才会生效。未发布、仓库私有或网络不通时，可使用公开镜像或下载后手动上传。
- 钉钉和企业微信当前的扫码流程未提供头像预填。通过 Web 接入时可点「下载头像」，终端向导会显示本地路径。平台允许设置头像时，上传这张 PNG。
- 接入已有 Bot 时保留平台头像。个人微信使用扫码登录，保留微信账号头像。Dashboard 里的图标用于标识 tab-ai，不表示远端头像已经更新。

如需指定镜像，把同一张图放在无需登录的 HTTPS 静态地址，并在启动 `tab-ai serve` 或接入向导前设置环境变量。

```sh
export TAB_AI_BOT_AVATAR_URL=https://static.example.org/tab-ai.png
```

将示例域名替换为自己的图片地址。地址会出现在授权二维码中，限 512 个字符，不能带凭证、查询参数或片段。不要在此使用本机 Dashboard 地址、访问令牌或含签名的临时链接。

<details>
<summary>图标的生成提示词（内置 ImageGen，保留三节点闭环，调整为蓝紫配色）</summary>

```text
Logo-brand / exact palette swap. Recolor the supplied tab-ai icon, preserving its accepted original silhouette and geometry exactly. Keep the entire composition locked to the source. Only the FOUR colors are changing. The desired result is a vivid, sophisticated ultramarine violet enterprise app icon, pure planar graphic art. Completely eliminate the green family. Use these exact solid spot-color substitutions:
1. All deep green background pixels and cutouts (the check, the hole, and the short message slot) become a single uniform, rich saturated iris indigo #4932D3. Full bleed from edge to edge to the four square corners. Visibly bright and electric, no dark navy.
2. All ivory (upper rounded-square task with its check and the descending band to the right) becomes pure snow white #FFFFFF.
3. All pale green (the lower-left agent ring, diagonal band to top, and horizontal strip) becomes luminous light lavender #CFBEFF.
4. All leaf-green (lower-right speech bubble with its tail) becomes saturated light periwinkle-blue #92B9FF, contrasting clearly with the violet field.
Respect the exact original junctions. All three symbols and the triangular opening must keep their original positions, size, weights and proportions. One memorable connected loop. Modern, purposeful, bold, clean high contrast, graphically flat even at 16 px. Absolutely no gradients, 3D, glow, shadows, extrusion, bevels, gloss, texture, outlines, embellishments, letters, new graphics, masks or borders. No mint, cyan, teal, green, yellow, warm accent or charcoal. No mockup. One flat square logo image only.
```

</details>
