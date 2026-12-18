---
packages: @parcha/agentrun
kind: feature
---
A run started by `agentrun claude`, `agentrun agy`, `agentrun codex` or `agentrun pi` without `--task` is now titled by where it was started: "Codex · acme/widget" in a checkout whose origin is a GitHub repository, else the folder's name ("pi · notes"). Before, every such run was titled "Claude Code session", "Codex session" and so on, so the runs list and the console couldn't tell them apart. `--task TEXT` still names the run, as before. The title comes from this machine alone: the session is never told it.
