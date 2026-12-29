---
packages: @parcha/agentrun-serve
kind: fix
---
The step line of a folder's sync (`computer.sync`) says how many bytes it read out of the computer (`fetch_bytes`) and how many milliseconds it waited for them (`fetch_ms`). Reads made at the same time are counted once.
