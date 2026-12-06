---
packages: @parcha/agentrun
kind: fix
---
Coming back to a pane shows the conversation you left. `agentrun claude`, `agentrun agy` and `agentrun codex` that join the agent's live pane, and `--run RUN_ID`, now open its last conversation instead of a blank new one: Claude Code's and agy's last terminal (as `-c` does), and Codex's latest thread (Codex's `resume --last`, which starts a new one when the session has none). A pane the command starts still opens a new conversation. The new `--new` flag opens a conversation beside the others: for `claude` and `agy` it refuses `-c` and `resume`; for `codex` it only drops the latest-conversation default, and arguments given go to Codex as given. Codex's leave line now names `agentrun codex --run RUN_ID --new` for a new one.
