---
packages: @parcha/agentrun-kernel, @parcha/agentrun-harness-codex, @parcha/agentrun-harness-claude, @parcha/agentrun-harness-acp, @parcha/agentrun-serve
kind: fix
---
The loopback model proxy can now check who calls it, not only the key it is sent (`ModelProxyOptions.peers`, Linux). The session's key is admitted only from a process the host named with `ModelProxy.admitProcess`, or a descendant of one. Each named process is pinned by its pid and start time, so a later process that takes the same pid is not admitted. The proxy's own process is admitted too, and the key is still required. Before, any process of the same user could read the key from the harness's environment and use the session's model credential. The Codex and Claude Agent local machines, OpenCode and Goose turn the check on and name the process they spawn. A host without `/proc` logs that and admits on the key alone, as before.
- `ModelProxy` has a new method, `admitProcess(pid)`. A host that implements `ModelProxy` itself adds it.
- `AcpProxy`'s result may carry `admit(pid)`. The ACP harness calls it with the agent's pid once the agent is spawned.
