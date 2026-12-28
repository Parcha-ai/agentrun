---
packages: @parcha/agentrun-serve
kind: fix
---
A call to an Archil disk whose HTTP/2 stream was closed or cancelled before any answer is tried again on a new connection, as one the endpoint reset with an error already was. Calls under way on the old connection still finish there.
