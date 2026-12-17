---
packages: @parcha/agentrun-kernel
kind: feature
---
An embedded computer that offers Wasm gets a dedicated `computer_wasm_run` tool. Its calls use the embedded permission and are never automatically replayed after an interruption.
