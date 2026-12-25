# antigravity-claude-plugin

[English](README.md) | 简体中文

在 Claude Code 中通过 `/agy:review` 调用本机官方 Google Antigravity CLI（`agy`）执行无头只读代码审查。

## 特性

- **自动沿用上次模型与思考等级**：默认不强制传 `--model` / `--effort`，原生沿用 `agy` 上次设置；显式传入后会在审查成功后自动记住，传 `--once` 仅本次生效，传 `--inherit-agy` 清除插件偏好并回到 `agy` 默认设置。`/agy:setup --model` 会先核对 `agy models` 列表再保存。
- **多目录工作区支持**：自动透传 Claude Code 主目录（`cwd`）和通过 `--add-dir` / `/add-dir` 加入的所有附加目录，同时读取 `~/.claude/settings.json` 中的 `permissions.additionalDirectories`（支持 `~/`）并做路径去重。仓库内的 `.claude/settings*.json` 可能来自不可信仓库，不会被直接读取，其中的目录由 Claude 作为会话目录通过 `--add-dir` 传入。
- **只读与结构化输出**：统一以 `agy --mode plan --input-format stream-json --output-format stream-json --json-schema ...` 运行，提示词经 stdin 传入，不修改工作区文件，按严重级别输出问题与文件行号定位。审查代理只能读取工作区目录及其所在 git 仓库根目录内的文件，并通过 `write_file(*)`、`command(*)` 禁止规则拒绝一切写文件和执行命令（代理可以自行退出计划模式，不能只靠 `--mode plan`）。
- **完整的改动收集**：在 Node 中预先收集暂存、未暂存、未跟踪（含新目录内）及 `--base` 分支改动，不受个人 git 配置影响。内容超出长度上限时按文件公平截断，被截断或未发送的文件会列在报告的 Warnings 中。
- **零依赖**：仅使用 Node.js 内置模块（要求 Node >= 18.18.0）。

## 安装

先确保本机已安装 `agy` 并完成登录：

```bash
agy login
```

作为 marketplace 插件安装：

```text
/plugin marketplace add wanghws/antigravity-claude-plugin
/plugin install agy@antigravity-claude-plugin
```

或克隆后本地直接使用：

```bash
git clone https://github.com/wanghws/antigravity-claude-plugin.git
claude --plugin-dir ./antigravity-claude-plugin
```

## 使用

在 Claude Code 会话中：

```text
/agy:setup
/agy:setup --list-models
/agy:review
/agy:review --base main
/agy:review --model gemini-4-neon-high --effort high
/agy:review --model gemini-4-hydrogen-medium --once 重点检查空指针和并发风险
/agy:review --inherit-agy
```

没有 git 改动时不会调用 `agy`；主目录与附加目录都不是 git 仓库时直接报错。

也可直接通过命令行运行：

```bash
node scripts/agy-review.mjs review --cwd /path/to/primary --add-dir /path/to/secondary
```

## 合规说明

- 本插件仅调用用户本机未修改的官方 `agy` CLI 及其本地登录态。
- 不读取、提取或中转任何 OAuth 令牌或凭证，不将 `agy` 改造为裸模型代理。
- `.env`、私钥、`.npmrc` 等疑似密钥文件和软链接不会发送给模型，只在报告中列出文件名。审查前会扫描审查代理可读的所有目录（包括被 `.gitignore` 忽略的目录、嵌套仓库、非 git 目录、软链接目标，以及可能含令牌的 `.git/config`），把找到的密钥文件以精确路径加入 `agy` 的 `read_file` 禁止规则，审查代理无法读取。
- 插件自身仅将非敏感的 `model` 与 `effort` 偏好保存在 `~/.config/agy-claude-plugin/prefs.json`（可通过 `AGY_CLAUDE_PLUGIN_PREFS` 覆盖），不修改 `~/.gemini/antigravity-cli/settings.json`。

## 已知限制

- **按文件名识别密钥。** 被复制或粘贴进普通文件的密钥值可能会发送给模型，包括不经过 git 直接改名、只粘贴其中一行，以及在分支提交里挪动内容。唯一的内容检查是：某个疑似密钥文件在工作区或暂存区被删除时，包含它全部内容的文件会被拦截。
- **禁止读取的规则只能写精确路径**，因为 `agy` 不支持通配符。文件名看起来普通的文件，即使里面有密钥，审查代理也能读取。
- **密钥扫描每个目录有条目上限**（300,000 个）。超出后报告会警告，git 看不到的疑似密钥文件（例如被忽略的）可能仍可被读取；git 能列出的密钥文件始终会被禁止读取。
- **大改动会被裁剪。** 超出长度上限的内容会被截断或不发送，并列在 Warnings 中。超过前 200 个或大于 256 KB 的未跟踪文件既不嵌入也不做内容检查，审查代理仍可能用 `read_file` 打开它们。
- **仓库自身 `.git/config` 里定义的 git 过滤器命令仍可能执行**，在 `git status`、`git diff` 时触发，这与在该目录运行任何 git 命令相同。只有 `.git` 目录本身不可信时才需要在意，例如随下载的压缩包一起来的 `.git`。
- **只强制禁止写文件和执行命令。** MCP 工具、浏览器、URL 抓取等其他 `agy` 工具按你保存的 `agy` 权限处理；无头模式下，除非你为它们保存过放行规则，否则会被拒绝。
