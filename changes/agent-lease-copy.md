---
packages: @parcha/agentrun-serve
kind: fix
---
The server now copies leases for computers held by agents into the lease table, just as it does for computers kept by runs. The original settings still govern access and cleanup.
