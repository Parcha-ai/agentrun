---
packages: @parcha/agentrun-serve
kind: fix
---
A working run records a keyed message sent with `expect_mode: "steer"` in the same transaction as its replay answer. If a restart interrupts the response, retry with the same key and body to recover the original message ID. Servers advertise this guarantee in `features.messages.durable_steer`.
