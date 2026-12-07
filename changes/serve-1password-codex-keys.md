---
packages: @parcha/agentrun-serve
kind: feature
---
A Codex pane's instructions end with the generated "Keys" section, as the other panes' do: the names of the 1Password keys granted to its agent and the `agentrun-secret` command that asks for them, read from the grants at each claim. Codex's commands now reach `agentrun-secret` through its exec-server relay, so Codex is told the names it may ask for. An agent granted nothing still gets no section.
