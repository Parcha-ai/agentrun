---
packages: @parcha/agentrun-serve
kind: fix
---
A Codex run's front gathers a streamed item's tiny pieces (a token at a time) before it redacts its window again, so a stream's cost stays linear in what it streams, and it streams an item to a client only once that client was actually sent the item's start.
