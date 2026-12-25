# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A Claude Code plugin (`agy`) that exposes `/agy:review` and `/agy:setup`, which shell out to the user's locally installed, unmodified Google Antigravity CLI (`agy`) to run headless, read-only code reviews. Zero dependencies: Node built-ins only, ESM (`.mjs`), Node >= 18.18.0. `README.md` is English and `README.zh-CN.md` is Chinese; keep both in sync. Code, prompts, and CLI output are in English.

## Commands

```bash
npm test                                                          # node --test tests/*.test.mjs
node --test --test-name-pattern="tokenizeArgs" tests/*.test.mjs   # single test
node scripts/agy-review.mjs review --cwd <dir> [--add-dir <dir>...] [--format json]
node scripts/agy-review.mjs setup [--list-models]
claude --plugin-dir .                                             # load plugin locally in Claude Code
```

There is no build or lint step. `AGY_BIN` overrides the `agy` binary and `AGY_CLAUDE_PLUGIN_PREFS` the prefs file; set both (plus `HOME`) to test without touching real state, as `tests/cli.test.mjs` does with `tests/fixtures/fake-agy.mjs`.

## Architecture

1. **Slash commands** (`commands/*.md`) are prompts for Claude, not code. They set `disable-model-invocation: true` so only the user can trigger them, never injected content via Claude. They pass the user's `$ARGUMENTS` through a quoted heredoc to `--args-stdin` so the shell never parses user text, and `review.md` tells Claude to forward every session `--add-dir` and use a 600000 ms Bash timeout. Plugin manifests live in `.claude-plugin/`.

2. **`scripts/agy-review.mjs`** builds the prompt, validates the review against the schema, and formats markdown/JSON. Its libs:
   - `lib/args.mjs` — per-command flag whitelists, `--args-stdin` tokenizing (quotes only at token boundaries, so apostrophes stay literal), Go-style `--timeout` durations.
   - `lib/prefs.mjs` — `resolveModelAndEffort` is side-effect free and returns a `change`; callers run `applyPrefsChange` only after success (review) or after model validation (setup). Precedence: `--inherit-agy` > CLI flags > remembered prefs > agy's own last setting. `--model` alone resets saved effort. `~/.gemini/antigravity-cli/settings.json` is read for display only, never written.
   - `lib/workspace.mjs` — resolves and dedupes dirs (`additionalDirectories` only from `~/.claude/settings.json`; repo-controlled `.claude/settings*.json` is deliberately ignored), then `collectGitSummaries` gathers per-repo status, stats, per-file diffs and untracked contents, skips likely-secret files and symlinks, and fits everything into one global character budget (`allocateBudget`: small files whole, the rest split fairly). Truncated and skipped files are returned so they can be listed in the prompt and the report's Warnings.
   - `lib/agy-runner.mjs` — spawns `agy` with the prompt on stdin and parses the final `event: "result"` line.

### Contract with agy

Verified against the installed `agy`; changing one piece usually means changing the others:

- Invocation: `--mode plan --input-format stream-json --output-format stream-json --json-schema <schema>`; stdin carries one line `{"event":"user","message":{"content":"<prompt>"}}`. The prompt never goes in argv, which avoids per-argument length limits.
- No allow-rule override. By default headless agy can read inside its workspace (`cwd` + `--add-dir`) and **denies reads outside it, which ends the turn with `status: SUCCESS` but no `structured_output`**. That is why repo roots of subdirectory workspaces are added as extra `--add-dir`s, and why a missing or schema-invalid `structured_output` is always a failure.
- Every run passes a temporary `--settings` file denying `write_file(*)` and `command(*)`. Plan mode alone is not enough: the agent can call `exit_plan_mode` on its own, and the user's saved agy allow rules would then let writes and commands through. Deny beats an allow for the same target.
- That file also gets `read_file(<absolute path>)` deny rules for likely-secret files, collected from several sources:
  - `scanSecretFiles`: a filesystem walk over every directory agy can read, with a per-root entry budget. It covers gitignored, nested-repo, and non-git dirs. Symlinks are resolved (link and real path both denied, cycle-safe, alias dirs walked after real ones). `.git` is not descended into, but its `config` files are denied, including submodule `modules/**` and worktree `commondir`. If the walk hits its budget, the report warns instead of aborting.
  - Uncapped `git ls-files` secret names per repo.
  - Rename taint across diff sections (`collectSecretTaintedPaths`).
  - Any diff or untracked file that contains every line of a deleted secret file. Only exact paths work; agy ignores `**` globs in these rules. A deny-rule hit does not end the turn. Session rules merge with the user's saved rules instead of replacing them.
- A run succeeds only if `status === 'SUCCESS'`, there is no `finished_reason` (`print_timeout`, `interrupted`, `error`), and the exit code is 0.
- When signed out, agy fails fast with `authentication required` on stderr and in `result.error`. Auth detection must match agy's actual phrases, not bare words like `login`.
- The agent cannot run commands, so all git context is pre-computed in Node and embedded in the prompt. New context the reviewer needs belongs in `workspace.mjs`.
- Git calls use `GIT_OPTIONAL_LOCKS=0`, `-c core.quotepath=off -c core.fsmonitor=false -c safe.bareRepository=explicit`, `--no-color --no-ext-diff --no-textconv --submodule=short` with explicit prefixes, `diff --name-status -z` (both sides of renames), and `status --porcelain=v1 -z --untracked-files=all`. This way repo or user config can neither run commands nor alter or hide output. Git failures throw instead of being treated as "no changes".
- Repository content in the prompt is marked as untrusted data, and file paths are JSON-encoded.
- Do not add `--disable-slash-commands`.

### Behavior worth knowing

- No changes in any repo: the script prints "No changes to review." and never calls agy. No git repo at all, or a `--base` that does not resolve in every repo: it errors.
- `agy models` has no JSON output in the installed version, so `parseModelsList` parses text.

### Compliance constraints (from README)

The plugin must only invoke the official `agy` CLI with its own local login. Never read, extract, or proxy OAuth tokens or credentials, and never turn `agy` into a raw model proxy. The only state the plugin persists is non-sensitive `{model, effort, updatedAt}` in `~/.config/agy-claude-plugin/prefs.json`.

## Tests

One test file per lib plus `cli.test.mjs`, which runs the real script against `fake-agy.mjs` (modes are picked with `FAKE_AGY_MODE`, and it logs argv and stdin to `FAKE_AGY_LOG`). Tests build real temp git repos (`tests/helpers.mjs`) and pass explicit `prefsPath` / `agySettingsPath` / `homeDir`, never the user's home. Keep new lib functions injectable the same way.
