---
packages: @parcha/agentrun-serve
kind: fix
---
OpenCode ends the turn after five consecutive unusable model answers. Unfinished streams and answers with only broken tool calls count together. A turn that ends on an answer that broke off or did not end cleanly fails too. A clean answer with no words and no call ends the turn with nothing said, which the server treats as it does any turn with no answer. The next message starts fresh.
