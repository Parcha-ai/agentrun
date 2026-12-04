---
packages: @parcha/agentrun-serve, @parcha/agentrun
kind: fix
---
EXPERIMENTAL (a Codex pane): a close of the TUI's connection reaches Codex's app-server as a close, with its code and reason, and a close from app-server reaches the TUI the same way. Before, the session's front ended both sides without a close whenever either one closed. So each time a person quit the TUI or attached again, app-server logged "Connection reset without closing handshake". A side that is dropped without a close still drops the other.

`agentrun codex` closes the connection it opens to check that the session is up, as a WebSocket client closes one (status 1000), once the session answers. Before, it cut the connection. On a hosted server, that connection stayed open about 11 s on each start and then was logged as a reset. Measured on a hosted server: it now lasts about 16 ms.
