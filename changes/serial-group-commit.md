---
packages: @parcha/agentrun-kernel
kind: fix
---
A session's serialized writer commits appends that arrive together as one: concurrent calls of a script's fan-out (up to 8 at once since replay-safe nested calls run concurrently) share a store round trip instead of each waiting for its own. Records keep call order, a read or a sync still sees exactly the appends made before it, and a group the store refuses is appended again one caller at a time, so each caller gets the outcome its own records would have had.
