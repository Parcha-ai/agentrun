---
packages: @parcha/agentrun-serve
kind: fix
---
A call too large for a run's channel, or holding a value that cannot cross it, now names what it called when the call carries no method name. A function handed across reads "a call of a handed function", and a stand-in called at its root reads its target's name. Before, both left the name empty ("a call of  is 50485458 bytes, past the channel's 33554432").
