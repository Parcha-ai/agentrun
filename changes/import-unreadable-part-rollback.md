---
packages: @parcha/agentrun-serve
kind: fix
---
When a session import skips an unreadable file, a later readable file can supply the requests it copied from that file. The imported run keeps those requests and their usage.
