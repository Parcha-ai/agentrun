---
packages: @parcha/agentrun-kernel
kind: fix
---
A host that closes its model proxy while a provider never ends a stopped answer no longer stays alive for up to four minutes. The proxy's stall bound and its keepalive each ran on a timer that held the process open after `close()`, until the timer ran out. Neither timer holds a process open now: the proxy's server does while it listens, and a closed proxy leaves nothing behind.
