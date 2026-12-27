---
packages: @parcha/agentrun-harness-claude
kind: fix
---
A Claude Agent turn that ended no longer leaves timers behind that could keep the process alive for up to 10 seconds. The waits for the CLI's last messages and for its exit now clear their timer as soon as they are over; their limits are the same.
