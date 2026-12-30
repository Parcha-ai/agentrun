---
packages: @parcha/agentrun-serve
kind: fix
---
OpenCode ends the turn after five consecutive unusable model answers. Unfinished streams and answers with only broken tool calls count together. A turn that ends on an empty answer fails too. The next message starts fresh.
