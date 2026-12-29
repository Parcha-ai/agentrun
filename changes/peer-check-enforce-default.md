---
packages: @parcha/agentrun-kernel
kind: breaking
---
The model proxy's peer check now refuses by default. Before, it only logged what it would refuse unless `AGENTRUN_MODEL_PROXY_PEER_CHECK=enforce` was set. Now a process that holds the session's key but isn't the session's own gets a 403 with no setting. `AGENTRUN_MODEL_PROXY_PEER_CHECK=log` keeps the old behavior: admit, and log `would_refuse`. `off` checks nothing. A connection the check can't attribute (`unreadable-unknown-pid`) is still admitted under `enforce` and logged `unattributed`. Any other value, a misspelt one included, enforces (`peerModeOf`; `PeerMode` gains `off`). On Linux, a host whose `/proc` can't be read now starts no model proxy unless it sets `log` or `off`, and the error says so (`PROC_UNREADABLE`).
