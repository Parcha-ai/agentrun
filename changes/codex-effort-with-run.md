---
packages: @parcha/agentrun
kind: fix
---
`agentrun codex` now tells you on stderr when `--effort` is passed beside `--run` or `--continue` (the run keeps the effort it was started with, and an invalid level is refused as when starting a run; an effort read only from Codex's config is still silent). Also, a run started with `--task` that fails before its terminal opens no longer overwrites the run remembered for `--continue`.
