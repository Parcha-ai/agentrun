---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: fix
---
`computers_release`, `DELETE /v2/computers/held/{id}` and the read of an ended computer include each process's `argv` and `started_at` in milliseconds since the epoch alongside its exit details.
