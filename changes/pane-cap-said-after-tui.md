---
packages: @parcha/agentrun
kind: fix
---
`agentrun claude`, `agy`, `codex` and `pi` now repeat the "`--max-cost-usd` is not applied" line after the terminal is left, just before the line on how to attach again. Before, it was printed only before the TUI opened, and a CLI that clears its screen on start (agy) erased it, so it was never seen. The run is still read once, and its cap is never changed.
