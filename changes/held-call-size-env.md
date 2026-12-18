---
packages: @parcha/agentrun-serve
kind: fix
---
A sized held computer's size env now reaches every program started on it, not only commands started with POST /v2/computers/held/{id}/exec or `computers_exec`. An `exec.run` or `process.start` sent to POST /v2/computers/held/{id}/call or through `computers_call` gets `AGENTRUN_CPUS`, `AGENTRUN_MEMORY_MB`, `AGENTRUN_DISK_GB` and `AGENTRUN_SIZE`, each where the size says it, under its own `params.env`, which wins a name both set. Other methods, an unsized computer, and params or an env that is not an object go as sent.
