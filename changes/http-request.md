---
packages: @parcha/agentrun-serve
kind: fix
---
The server now shares its raw path and Accept checks across startup, host handling, access logs and timeline reads, with no change in behaviour.
