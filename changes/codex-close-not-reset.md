---
packages: @parcha/agentrun
kind: fix
---
EXPERIMENTAL (a Codex pane): `agentrun codex` closes the connection it opens to check that the session is up, as a WebSocket client closes one (status 1000), once the session answers. Before, it cut the connection. On a hosted server, that connection stayed open about 11 s on each start and then was logged as a reset. Measured on a hosted server: it now lasts about 16 ms.
