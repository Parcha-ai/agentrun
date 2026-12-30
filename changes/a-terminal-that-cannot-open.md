---
packages: @parcha/agentrun
kind: fix
---
`agentrun claude`, `codex`, `grok` and `muse` look whether they can write where the terminal's files go before they start a run, and say the folder, the reason and the variable that names another place when they can't. A program that ends with an error before it opened the run is said so, and a run the command started for it is cancelled; a run named with `--run` is left as it is, with the line to attach again.
