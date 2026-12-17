---
packages: @parcha/agentrun-computer-bench
kind: fix
---
The computer benchmark recognizes `wasm.run` and checks for the `wasm` capability before the task uses it. With `exec: deny`, neither agents nor oracles can run Wasm. Bench calls require a completed receipt. Records keep the size and hash of a module without its bytes.
