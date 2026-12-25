---
packages: @parcha/agentrun-serve
kind: fix
---
The server's reads of a run (its page, timeline, usage, trace and cost) no longer fetch or parse the state its harness keeps only to go on from: its process journal's batches and the pieces of a terminal's saved files. Each such record is read as its ids, kind and name, so what a read answers is unchanged. An Antigravity terminal's timeline reads the pieces of its newest conversation alone, and only when it changed. A run that kept much state is read faster, and other requests wait less while it is. A runner reads the state whole, as before.
