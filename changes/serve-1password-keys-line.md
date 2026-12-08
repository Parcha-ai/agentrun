---
packages: @parcha/agentrun-serve
kind: feature
---
A pane's instructions name the 1Password keys granted to its agent: a "Keys" section, generated at each claim (`onepassword/keys-section.ts`, through the pane-instructions hook), lists the names (`Keys: GH_TOKEN, LINEAR_API_KEY.`) and the `agentrun-secret` command that asks for them. Names only, never a reference or a value. An agent granted nothing gets no section, and a codex pane gets none until its commands are covered.
