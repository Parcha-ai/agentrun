---
packages: @parcha/agentrun-serve
kind: fix
---
EXPERIMENTAL panes (`AGENTRUN_EXPERIMENTAL_CODEX_TUI=1`): a Claude Code pane starts its CLI with `CLAUDE_CODE_MAX_OUTPUT_TOKENS=32000`, so each model request asks for at most 32000 output tokens. The run's spend cap holds a request's output bound until it is booked, and a request the CLI drops part way (an Esc) or whose stream ends with no usage is booked at up to that hold. With the CLI's own bound (128000 for a model that thinks), one Esc on a capped pane could spend nearly all the cap had left. A lower `CLAUDE_CODE_MAX_OUTPUT_TOKENS`, set in the server's environment or as an agent's secret, wins; a higher one, or one that is not a whole number, is held to 32000.
