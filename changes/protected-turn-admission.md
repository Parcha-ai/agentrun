---
packages: @parcha/agentrun-kernel, @parcha/agentrun-serve
kind: fix
---
Protected turns size routed answers for the most expensive serving rate before reserving room. An answer that cannot fit at its minimum size is refused. The model key keeps its own check, and the serving deployment still determines the charge. Only the host's compile request can use funded learning room, within the turn guard. Concurrent decisions count at their own meter. A model waiting for a paid call to enter the shared booking rechecks room for up to five seconds.
