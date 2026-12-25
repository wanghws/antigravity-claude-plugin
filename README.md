# antigravity-claude-plugin

English | [简体中文](README.zh-CN.md)

Run headless, read-only code reviews from Claude Code with `/agy:review`, powered by the official Google Antigravity CLI (`agy`) installed on your machine.

## Features

- **Remembers your model and effort**: no `--model` / `--effort` is forced by default, so `agy` keeps its last setting. Values you pass explicitly are saved after a successful review. `--once` applies them to a single run, and `--inherit-agy` clears the plugin preferences and returns to `agy`'s defaults. `/agy:setup --model` checks the name against `agy models` before saving.
- **Multi-directory workspaces**: forwards the Claude Code primary directory (`cwd`) and every directory added with `--add-dir` / `/add-dir`, plus `permissions.additionalDirectories` from `~/.claude/settings.json` (supports `~/`), with path deduplication. Repository-level `.claude/settings*.json` may come from an untrusted repo, so the script never reads it directly. Claude passes those directories in as session directories via `--add-dir`.
- **Read-only, structured output**: always runs `agy --mode plan --input-format stream-json --output-format stream-json --json-schema ...` with the prompt on stdin, never modifies the workspace, and reports findings by severity with file and line locations. The reviewer can only read files inside the workspace directories and their git repository roots. `write_file(*)` and `command(*)` deny rules block every write and command, because the agent can leave plan mode on its own and `--mode plan` alone is not enough.
- **Complete change collection**: staged, unstaged, untracked (including files in new directories), and `--base` branch changes are collected in Node, unaffected by personal git config. When content exceeds the size limit, files are truncated fairly, and every truncated or omitted file is listed under Warnings in the report.
- **Zero dependencies**: Node.js built-in modules only (Node >= 18.18.0).

## Installation

Make sure `agy` is installed and signed in:

```bash
agy login
```

Install as a marketplace plugin:

```text
/plugin marketplace add wanghws/antigravity-claude-plugin
/plugin install agy@antigravity-claude-plugin
```

Or clone it and load it locally:

```bash
git clone https://github.com/wanghws/antigravity-claude-plugin.git
claude --plugin-dir ./antigravity-claude-plugin
```

## Usage

In a Claude Code session:

```text
/agy:setup
/agy:setup --list-models
/agy:review
/agy:review --base main
/agy:review --model gemini-4-neon-high --effort high
/agy:review --model gemini-4-hydrogen-medium --once focus on null dereferences and race conditions
/agy:review --inherit-agy
```

When there are no git changes, `agy` is not called. If neither the primary nor any added directory is a git repository, the command fails with an error.

You can also run the script directly:

```bash
node scripts/agy-review.mjs review --cwd /path/to/primary --add-dir /path/to/secondary
```

## Compliance

- The plugin only invokes the user's local, unmodified official `agy` CLI and its local sign-in.
- It never reads, extracts, or relays OAuth tokens or credentials, and never turns `agy` into a raw model proxy.
- Likely-secret files such as `.env`, private keys, and `.npmrc`, as well as symlinks, are never sent to the model; only their names appear in the report. Before each review, every directory the reviewer can read is scanned, including gitignored directories, nested repositories, non-git directories, symlink targets, and `.git/config` files that may hold tokens. Secret files found are added to `agy`'s `read_file` deny rules by exact path, so the reviewer cannot open them.
- The plugin itself only stores non-sensitive `model` and `effort` preferences in `~/.config/agy-claude-plugin/prefs.json` (override with `AGY_CLAUDE_PLUGIN_PREFS`), and never modifies `~/.gemini/antigravity-cli/settings.json`.

## Known limitations

- **Secrets are detected by file name.** Secret values copied or pasted into ordinary files may be sent to the model, whether the whole file was moved without git, a single line was pasted, or the move happened in a branch commit. The only content-based check catches a file that contains every line of a likely-secret file deleted in the working tree or index.
- **Read deny rules use exact paths only**, because `agy` ignores glob patterns. A file whose name looks ordinary is readable by the reviewer even if it holds secrets.
- **The secret scan has a per-directory budget** (300,000 entries). Past it, the report warns and likely-secret files outside git's view, such as gitignored ones, may be readable. Secret-named files that git lists are always denied.
- **Large changes are trimmed.** Content beyond the size budget is truncated or left out and listed under Warnings. Untracked files beyond the first 200, or past 256 KB, are neither embedded nor content-checked, and the reviewer may still open them with `read_file`.
- **Git filter drivers defined in a repository's own `.git/config` can still run** during `git status` and `git diff`, as with any git command in that directory. This matters only when that `.git` directory is untrusted, for example one that arrived inside a downloaded archive.
- **Only writes and commands are force-denied.** Other agy tools, such as MCP tools, the browser, and URL fetching, follow your saved agy permissions. In headless mode they are denied unless you saved an allow rule for them.
