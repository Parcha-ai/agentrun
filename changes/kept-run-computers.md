---
packages: @parcha/agentrun-serve
kind: fix
---
The server now keeps a derived copy of each kept run computer’s lease, which no other part of the server reads yet.
