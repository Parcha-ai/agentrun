---
packages: @parcha/agentrun-computer
kind: feature
---
Paired embedded computers can run WebAssembly text or compiled modules up to 16 KiB through `computer_wasm_run`. A mismatched receipt leaves the outcome uncertain and the call is never retried automatically. Pair the device again to switch between simulated and physical execution. Embedded devices use protocol 0.3. Other computers keep protocol 0.2. A default install includes the WABT compiler. If you omit optional dependencies, install `wabt@1.0.39` for text and preset programs or send a compiled module.
