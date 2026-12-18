---
packages: @parcha/agentrun-serve
kind: feature
---
Exec reads say how their output is written and how the command ended, and exec tasks say how long they are kept. These are new fields on existing answers; nothing is removed or renamed.
- `GET /v2/computers/held/{id}/exec/{process_id}`: each of `stdout` and `stderr` carries `"encoding": "base64"`, the same key and value a `computers_call` answer uses for its own base64 data. The answer adds `kept_until`, in ms since the epoch: the time until which a kept end is read (a day after it was kept). It is null while the command runs, and for a process `/exec` did not start.
- MCP `computers_exec` tasks: a completed task's value carries `ended_by` (`itself`, or `release` when `computers_release` killed it), so a client that sees `signal: "KILL"` can tell a release's kill from its own `tasks/cancel`. `tasks/get` reads an ended command through that route, which keeps its end for a day. Its `ttlMs` now gives that keep: it counts from the task's `createdAt` (the command's start) to `kept_until`, as the Tasks extension defines `ttlMs` ("duration from creation"). Before, `ttlMs` was always null. It is still null while the command runs.
- The release answer's `processes` carries no output, so it gets no `encoding`. The completed task's value already had one (`utf8` or `base64`).
