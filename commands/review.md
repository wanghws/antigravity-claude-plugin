---
description: Run a read-only Antigravity (agy) code review on the current workspace and all --add-dir directories, inheriting your last model and thinking effort.
argument-hint: "[--base <ref>] [--model <name>] [--effort <level>] [--once] [--inherit-agy] [--timeout <duration>] [focus]"
allowed-tools: Bash(node:*)
disable-model-invocation: true
---

Run a headless, read-only Antigravity CLI (`agy`) code review using the plugin companion script.

Steps:
1. Determine the current primary working directory (`<cwd>`).
2. Collect EVERY additional directory attached to this Claude Code session (from `--add-dir` startup flags or `/add-dir` commands executed during this session).
3. Run this command with the Bash tool's `timeout` set to `600000`:
   ```bash
   node "${CLAUDE_PLUGIN_ROOT}/scripts/agy-review.mjs" review --cwd '<cwd>' <one --add-dir '<dir>' per additional session directory> --args-stdin <<'AGY_ARGS'
   $ARGUMENTS
   AGY_ARGS
   ```
   - The user's arguments go only between the `<<'AGY_ARGS'` and `AGY_ARGS` lines, copied verbatim. Never place them on the command line itself, and keep the delimiter quoted so the shell does not interpret them.
   - Omit `--add-dir` if no additional directories are attached.
   - If the user did NOT pass `--model` or `--effort`, do NOT invent or inject them—let the script inherit the last-used model and thinking effort.
   - If the user passed a `--timeout` longer than `540s`, run the command in the background instead, because a foreground Bash call stops after 10 minutes.
4. Present the returned review report clearly to the user, preserving file/line references, severity levels, the effective model/source header, warnings, reviewed workspaces, and the `conversation_id`. If the command exits non-zero, surface the exact error message and suggested fix (such as running `agy login`).
