---
packages: @parcha/agentrun-computer
kind: fix
---
Modal's size catalog and launch validation cap memory at 336 GiB, its published CPU-only ceiling. Requests above it are refused before a sandbox is created.
