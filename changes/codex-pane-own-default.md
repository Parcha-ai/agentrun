---
packages: @parcha/agentrun-serve
kind: fix
---
A Codex pane (`agentrun codex`) on an agent of another harness whose definition names no model now runs Codex's own default, as a codex agent would: `AGENT_MODEL_CODEX`, else `AGENT_MODEL`. It used to run the agent's harness's default, so a pi agent's Codex pane ran `AGENT_MODEL_PI` (or `AGENT_MODEL`) and a server's codex-only default was never used there. A model the agent's definition names is still the pane's model, and pi, Claude Code and agy panes are unchanged. The model is chosen once, at the pane's start, and a cap's checks at the start price the same model.
