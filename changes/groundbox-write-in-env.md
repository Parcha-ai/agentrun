---
packages: @parcha/agentrun-computer
kind: fix
---
On Groundbox, what the adapter writes into a command's input, up to 64 KiB, goes in the `env` of its call, whose values Groundbox documents it never writes down.
