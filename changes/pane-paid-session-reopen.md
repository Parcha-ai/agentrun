---
packages: @parcha/agentrun-serve
kind: fix
---
EXPERIMENTAL (a Codex or pi pane): when the store refuses one write while a pane's end settles its paid calls, the pane opens its paid-tools session again before settling what is left. Before, one refused write failed the session for the rest of the claim, so every settle after it failed too, and a metered job still running at the end (a fal submit) was left out of the run's cost, read as absorbed. The reopened session books each step still open once: a settle the store refused is written as it was asked, receipt included, and any other open step the way a later claim would book it (a pending job at its hold, or unknown with its receipt). The log line for a fallback settle that fails no longer calls an MCP call a web request.
