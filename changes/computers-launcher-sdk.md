---
packages: @parcha/agentrun-client, repo
kind: feature
---
Held computers from a script, with tests that need no network. The Python client's `agentrun.computers` and the TypeScript client's `@parcha/agentrun-client/computers` start a computer and hand back a handle:
- **Start:** `gpu="H100!"`, `cpus`, `memory_gb`, an image (a ref or id, or an `Image` to build), `volumes`, `name` and `max_seconds`.
- **Handle:** `exec`, `run`, `push` (a local directory, sent as a tar), `read`, `write`, `port`, and `release`. As a context manager it releases on any exit.
- **Fan-out:** `spawn` starts several computers, and `gather` waits for several processes.

Waits of any length go out as waits of at most 50 seconds. A server without a feature yet refuses it as `NotSupportedYet`, naming the option.

`agentrun.computers.testing.FakeComputers` (and `@parcha/agentrun-client/computers/testing`) runs a launcher's tests in a temporary folder:
- commands run as local processes, or a registered responder answers them;
- volumes are shared between computers;
- the lifetime cap is enforced on a clock the test moves;
- `left()` lists anything the launcher forgot to release.

`examples/computers/soup_job.py` is a whole GPU launcher with its tests on the fake.
