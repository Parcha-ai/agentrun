---
packages: @parcha/agentrun-harness-codex
kind: fix
---
With the host's gate on, a code-mode script's nested call no longer waits for a log line of its own before it runs. Codex writes a nested call (its own `exec-<uuid>` id) under its script's `exec` line and never gives it a `function_call` line, but the harness's barrier looked for one: every replay-safe nested call waited out its tries (750 ms), logged "declined a call whose function_call line is not in the log", and then ran anyway. Code mode now ties every gated fresh nested call to its script's line, as it already did for a `never` call, and the barrier holds only the model's own calls. Measured on two templates, one run each: no false "declined" lines, where there had been 274 on one; a run took 195.5 s against 253.7 s on the first and 42.7 s against 47.3 s on the second.
