---
packages: @parcha/agentrun
kind: fix
---
A read the server is too busy for no longer ends the command. When the server turns a read away because too many are under way or it is behind (429 `caller_busy`, 503 `server_busy` or `loop_behind`), `agentrun claude --run`, `agentrun codex` and the other commands that read wait as long as the server names and send the read again, for up to two minutes, as they already did while a server restarts. Before, they ended with exit 1 at the first such answer. A write with no `Idempotency-Key` is still sent once.
