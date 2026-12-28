---
packages: @parcha/agentrun-serve
kind: feature
---
Set `AGENTRUN_COMMAND_GRANTS=strict` on every runner to keep operator GitHub and run-supplied 1Password tokens out of shell, background and pane commands. Trusted workspace checkouts, MCP references and explicit pane grants still work. Leave it unset or use `legacy` for the previous behavior.
