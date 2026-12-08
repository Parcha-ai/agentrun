---
packages: @parcha/agentrun-kernel
kind: feature
---
The model proxy's peer check names what it could not read. When it would refuse a connection because a process of the user hides its open files (`unreadable-unknown-pid`), its log line now gives each such process its parent pid and its name (/proc/<pid>/stat and comm, which a process that hides its files still shows), beside the pid and start time it gave before. It also gives the host the check let hide its files: the proxy's own process and each of its parents, by the same fields. The line names no command line and no environment. The verdict is unchanged, and so is what the check admits or refuses. `PeerVerdict` gains an optional `host`, set on that step only.
