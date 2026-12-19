# 发布指南

当前仓库只有 CI 验证工作流。合并 PR、推送 tag 或创建 GitHub Release 均不会自动发布 npm。本次目标版本为 `0.4.0`，tag 为 `v0.4.0`，npm 包为 `tab-ai@0.4.0`。

## 1. 合并版本 PR

版本 PR 同步 package.json、package-lock.json 的根版本、CLI 与协议客户端中的版本，以及安装示例和 [版本说明](releases/v0.4.0.md)。后续升级用 `rg -n '0\.4\.0' src test package.json package-lock.json README.md docs` 检查需要同步的位置；保留描述旧版本限制的历史说明。

等待 PR 的 Linux/macOS、Node 22.16/24 和 Pi 集成 CI 通过后合并。发布从合并后的提交开始，使用独立、干净的 checkout，不在运行服务的目录执行 npm ci。

## 2. 构建并检查同一份 tarball

以下命令在新的发布目录内执行。需要 Node.js 22.16+、npm，以及已登录且有仓库权限的 GitHub CLI；推荐使用 CI 覆盖的 Node 24。

```sh
git clone https://github.com/dujl/tab-ai.git tab-ai-release-0.4.0
cd tab-ai-release-0.4.0
git checkout main
git status --short
node -p "require('./package.json').version"
npm ci
npm run verify
node dist/cli.js --version
mkdir -p release-artifacts
npm pack --dry-run
npm pack --pack-destination release-artifacts
tar -tzf release-artifacts/tab-ai-0.4.0.tgz
shasum -a 256 release-artifacts/tab-ai-0.4.0.tgz
```

确认源码无修改、package.json 与 CLI 均显示 0.4.0。包内应有 dist/cli.js、网页静态资源、配置模板、README、LICENSE 和 docs；不应有 .github、用户数据或凭证。`verify` 已包含安装包文档与链接检查。

**当前没有 prepack/prepublishOnly 构建钩子**，直接在源码目录执行 npm publish 可能发布缺失或陈旧的 dist。必须先完成上述验证和打包，之后始终发布这一个 tarball。

在临时前缀安装该 tarball，验证包能独立运行，不替换已有服务：

```sh
TAB_AI_RELEASE_PREFIX="$(mktemp -d)"
npm install --global --prefix "$TAB_AI_RELEASE_PREFIX" ./release-artifacts/tab-ai-0.4.0.tgz
"$TAB_AI_RELEASE_PREFIX/bin/tab-ai" --version
"$TAB_AI_RELEASE_PREFIX/bin/tab-ai" --help
```

应输出 0.4.0 和帮助信息。此检查不启动 Bot，也不替代真实 Agent/IM 租户联调。

## 3. 创建 tag 和 GitHub Release 草稿

确认当前 HEAD 是通过 CI 的合并提交，再创建 tag。若已有同名 tag，先核对来源，不能移动已发布 tag。

```sh
git tag -a v0.4.0 -m "tab-ai 0.4.0"
git push origin v0.4.0
gh release create v0.4.0 ./release-artifacts/tab-ai-0.4.0.tgz \
  --verify-tag --draft --title "tab-ai 0.4.0" \
  --notes-file docs/releases/v0.4.0.md
```

草稿先附上验证过的 npm tarball。GitHub 自动生成的 Source code zip/tar.gz 不包含构建后的 dist，不能替代这个 npm 安装包。

## 4. 手动发布 npm

在可信交互终端登录公共 npm，确认自己是 tab-ai 的维护者，且 0.4.0 尚未被使用：

```sh
npm login --registry=https://registry.npmjs.org/
npm whoami --registry=https://registry.npmjs.org/
npm owner ls tab-ai --registry=https://registry.npmjs.org/
npm view tab-ai versions --json --registry=https://registry.npmjs.org/
npm publish ./release-artifacts/tab-ai-0.4.0.tgz --dry-run --access public --tag latest --registry=https://registry.npmjs.org/
npm publish ./release-artifacts/tab-ai-0.4.0.tgz --access public --tag latest --registry=https://registry.npmjs.org/
```

按 npm 提示完成双因素认证。dry-run 只能检查打包行为，不能证明账号一定拥有发布权限。同一个包名和版本一旦发布不能覆盖重发。

本次是正式版本，使用 latest；未来预发布版本应使用如 `0.5.0-rc.1` 和 `--tag next`，避免影响默认安装。

## 5. 验证公共包并公开 Release

```sh
npm view tab-ai@0.4.0 version dist.integrity dist.tarball --registry=https://registry.npmjs.org/
npm view tab-ai dist-tags --json --registry=https://registry.npmjs.org/
TAB_AI_NPM_PREFIX="$(mktemp -d)"
npm install --global --prefix "$TAB_AI_NPM_PREFIX" tab-ai@0.4.0 --registry=https://registry.npmjs.org/
"$TAB_AI_NPM_PREFIX/bin/tab-ai" --version
"$TAB_AI_NPM_PREFIX/bin/tab-ai" --help
gh release edit v0.4.0 --draft=false
```

确认公共包为 0.4.0、latest 指向该版本，临时安装的 CLI 可用，再公开 GitHub Release。发布后通知使用者升级，并按 [维护指南](operations.md) 等待活动工作结束后重启。

## 失败处理与后续自动化

- npm 上传结果不明时，先用 npm view 查询版本，不能直接认定发布失败。若版本已存在，核对 dist.integrity 与本地 `npm pack --json --dry-run` 的 integrity。
- npm 发布失败时保留 Release 草稿，修复认证或网络问题后重试同一 tarball。若要修改代码且版本已发布，使用新版本与新 tag。
- npm 成功而 GitHub Release 公开失败时，只需重试公开草稿。已发布版本有问题时，发布修复版本；必要时把 latest 指回已确认可用的旧版本，不移动旧 tag 或覆盖旧包。
- 后续可单独增加 GitHub Actions 发布工作流，配置 npm Trusted Publisher（仓库 dujl/tab-ai、准确的工作流文件名和可选 Environment），使用 GitHub 托管 runner 与 `id-token: write`。当前 npm 要求 CLI 至少 11.5.1、Node 至少 22.14.0；本项目仍需满足自身的 Node 22.16+ 要求。配置允许的发布动作，验证 tag 与包版本一致并复用完整 CI 验证后再上传。具体设置以 [npm Trusted publishing 文档](https://docs.npmjs.com/trusted-publishers/) 为准。

官方参考：[npm publish](https://docs.npmjs.com/cli/v11/commands/npm-publish/)、[发布的双因素认证要求](https://docs.npmjs.com/requiring-2fa-for-package-publishing-and-settings-modification/)。
