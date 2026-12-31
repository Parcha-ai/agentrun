---
packages: @parcha/agentrun-serve
kind: fix
---
A managed workflow needs a recorded action when its agent can act. Only Pi relies entirely on granted tools. Other harnesses, including custom harnesses, require action evidence even with no tools listed. Reads, folder listings, questions, private file edits and the default browser cannot substitute for it. Recorded reads still need to be replayed.
