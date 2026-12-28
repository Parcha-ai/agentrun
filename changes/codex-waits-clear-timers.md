---
packages: @parcha/agentrun-harness-codex
kind: fix
---
Three bounded waits, for Codex's app-server to exit and for a stopped drive's last writes, clear their timer as soon as they are over. A timer left set could keep the process alive for up to 2 s more.
