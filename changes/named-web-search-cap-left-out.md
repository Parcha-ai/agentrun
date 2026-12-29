---
packages: @parcha/agentrun-serve
kind: fix
---
A `web_search` an agent names, which only a spend cap keeps out, no longer refuses the run. That covers claude-agent's or codex's own search picked with no priced search held, and the server's `native` ceiling. The run starts without it, and `tools_left_out` says why, as it does for a default: "web_search is one of this agent's tools, and this run has none: …". A definition with a default cap and that pick saves with no refusal.
