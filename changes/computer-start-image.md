---
packages: @parcha/agentrun-serve
kind: fix
---
`computers_start` and the held computer's HTTP responses now report the image the computer started from even when the provider or a requested size selected it. An unknown image remains null.
