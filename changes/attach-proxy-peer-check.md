---
packages: @parcha/agentrun-serve
kind: fix
---
EXPERIMENTAL: the Codex pane's and the pi pane's model proxies now check who sends their key, as the terminal panes' and every adapter's proxy do. Before, any local process that had the key could use them. Now the Codex pane takes the key only from app-server, and the pi pane only from pi. Under `AGENTRUN_MODEL_PROXY_PEER_CHECK=enforce` they refuse any other process with a 403. By default they log `would_refuse` and still answer.

- Where the pane's jail runs app-server, the pane admits the jail's first child (`jailedProcessOf`). Under tier A, app-server runs as the jail's own uid, which the proxy admits on the key. The Codex pane now asks its jail before it starts the proxy, so the proxy knows that uid.
