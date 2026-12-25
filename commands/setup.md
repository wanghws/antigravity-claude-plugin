---
description: Check Antigravity CLI (agy) status, inspect or update default model/effort preferences for /agy:review.
argument-hint: "[--model <name>] [--effort <level>] [--inherit-agy] [--list-models]"
allowed-tools: Bash(node:*)
disable-model-invocation: true
---

Check the local Antigravity CLI (`agy`) installation, authentication status, and `/agy:review` model/effort preferences.

Run:
```bash
node "${CLAUDE_PLUGIN_ROOT}/scripts/agy-review.mjs" setup --args-stdin <<'AGY_ARGS'
$ARGUMENTS
AGY_ARGS
```

The user's arguments go only between the `<<'AGY_ARGS'` and `AGY_ARGS` lines, copied verbatim; never place them on the command line itself, and keep the delimiter quoted.

Present the status output concisely to the user. Never inspect, read, or print any credential or token files.
