---
packages: @parcha/agentrun-serve
kind: fix
---
On a run's page, a message, stop or other act refused because the server was starting no longer leaves its banner up once the server is back: the banner goes when the run is read again.
The starting server's 503, and the one given while a server hands over to another, now carry `details.reason` `server_unavailable`, so the console and the clients wait them out for reads and for writes with an Idempotency-Key, as for any restart.
