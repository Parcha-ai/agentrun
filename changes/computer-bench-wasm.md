---
packages: @parcha/agentrun-computer-bench
kind: fix
---
The computer benchmark recognizes `wasm.run` and checks for the `wasm` capability before the task uses it. With `exec: deny`, neither agents nor oracles can run Wasm. Setup and oracle calls require a completed receipt. A lost reply, a rejection or an invalid completion stops the attempt without scoring or automatic retry. Records keep the size and hash of a module without its bytes.
