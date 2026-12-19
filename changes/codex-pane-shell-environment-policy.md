---
packages: @parcha/agentrun-serve, @parcha/agentrun-harness-codex
kind: fix
---
The Codex pane's session config sets the headless Codex harness's `shell_environment_policy`: a command the model runs starts from the core variables (PATH, HOME, USER, ...) alone, less `HARNESS_*`, `*TOKEN*` and the model proxy's key variable (`AGENTRUN_SESSION_MODEL_KEY`, named because no pattern matches it). The pane's model key and its MCP token stay in app-server's own environment, where Codex's provider and MCP client read them, and reach no command's environment, whatever Codex sends exec-server. Variables Codex adds and keys a command is granted are set over the policy, as before. `@parcha/agentrun-harness-codex/facts` also exports `SHELL_ENVIRONMENT_POLICY` and `excludedName`.
