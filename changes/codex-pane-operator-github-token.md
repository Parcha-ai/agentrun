---
packages: @parcha/agentrun-serve
kind: feature
---
A Codex pane of a run started with `"github": "operator"` now hands the run's GitHub token to its shell commands, as pi and Claude Code panes already do: each command Codex starts through its exec server, and each `!command` a person runs in the pane, gets `GH_TOKEN`, `GH_PROMPT_DISABLED=1`, `GIT_TERMINAL_PROMPT=0` and the https://github.com credential helper in its own environment, so `git push` and `gh` work there. The runner adds them to the command on its way to the exec server, so Codex, its rollout and the TUI never see the token, and every token handed is cut from what commands print. A pane under a bash policy gets none, and the claim's release revokes the token as before.
