---
packages: @parcha/agentrun-serve, @parcha/agentrun-kernel
kind: fix
---
EXPERIMENTAL: a terminal-UI pane's model proxy (Claude Code's, agy's) now checks who sends its key, as every adapter's proxy already does. Before, any local process that had the key could use the proxy. Now it takes the key only from each terminal's CLI. Under `AGENTRUN_MODEL_PROXY_PEER_CHECK=enforce` it refuses any other process with a 403. By default it logs `would_refuse` and still answers.

- Where the pane's jail runs the CLI, the jail starts it as its child, so the CLI's pid isn't the one the terminal spawned. The pane admits the jail's first child (`jailedProcessOf`). Under tier A the CLI runs as the jail's own uid, which the probe names, and the proxy admits sockets of that uid on the key.
- `ModelProxy.admitProcess` also takes a promise of a pid, for a process the host learns only after it spawns a wrapper. Each check waits for the promise to settle.
