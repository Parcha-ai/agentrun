---
packages: @parcha/agentrun-kernel, @parcha/agentrun-harness-codex, @parcha/agentrun-harness-claude, @parcha/agentrun-harness-acp, @parcha/agentrun-serve
kind: fix
---
The loopback model proxy can now check who sends the session's key, not only the key (`ModelProxyOptions.peers`, Linux). Before, any process of the same user could read the key from the harness's environment and use the session's model credential. Now every process that holds the client's socket must be one the host named with `ModelProxy.admitProcess`: the exact process, pinned by its pid and start time, never one of its children and never the host itself. A connection with no holder, or one that is gone, is refused. The check only logs by default: each connection it would refuse is logged once as `would_refuse`, with the session, the reason and the holders' pids, never a key. Setting `AGENTRUN_MODEL_PROXY_PEER_CHECK=enforce` refuses them with a 403. The key is still required either way. The Codex and Claude Agent local machines, OpenCode and Goose turn the check on and name the process they spawn. A host without `/proc` logs that once and admits on the key alone.
- `ModelProxy` has a new method, `admitProcess(pid)`. A host that implements `ModelProxy` itself adds it.
- `AcpProxy`'s result may carry `admit(pid)`. The ACP harness calls it with the agent's pid once the agent is spawned.
- `@parcha/agentrun-kernel/host` exports `PEER_CHECK_ENV` and `peerModeOf(env)`.
