---
packages: @parcha/agentrun-serve
kind: fix
---
A file call in a computer (write, writeNew, append, remove) asks what is at every folder on its way, and at its path, in one batch instead of one stat after another, so a write to a nested path costs one round trip to the computer for its checks rather than one per folder. The checks and their order are unchanged: a link on the way is still refused before anything changes.
