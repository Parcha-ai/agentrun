---
packages: @parcha/agentrun-serve
kind: fix
---
EXPERIMENTAL panes (`AGENTRUN_EXPERIMENTAL_CODEX_TUI=1`): a pane's model request that its CLI stopped part way is now booked at a figure, at most what the cap held for it. That covers a person's Esc in Claude Code, or the CLI going mid-answer. Before, it was booked at an unknown cost. A capped pane then refused every later request with `spend_cap_reached: Not sent: what the run has spent is unknown`, so Claude Code answered nothing and called no tool for the rest of the run, and the run ended with an unknown cost. The pane now books each request by the same rule every run's requests take. A request lost on its way is booked at its hold, and one the provider refused before answering at $0.
- A capped pane's cap now reads what the run spent the way every run's cap does: each request at the figure it was booked at. Before, it read the run's cost, which stays unknown for a request lost on its way (a gateway timeout) or answered with no price. So one gateway timeout refused every later request of a capped pane, as a stop did. The run's cost still reads unknown for such a request.
- A Claude pane's proxy now admits `structured-outputs-2025-12-15`, the beta the pinned Claude Code's terminal UI adds to its side requests that ask a structured answer. Before, each such request was refused (403).
