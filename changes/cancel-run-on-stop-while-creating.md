---
packages: @parcha/agentrun
kind: fix
---
Stopping `agentrun pi`, `agentrun claude`, `agentrun codex`, `agentrun grok`, or `agentrun muse` with SIGINT, SIGTERM, or SIGHUP while the run-creation request is still in flight now waits briefly for the server's answer and cancels any new run it started (or prints how to list runs if the request never answers in time) instead of leaving the run going unattached. Also keeps the idempotency key when a retried `agentrun pi` message after a lost answer receives a 429 refusal.
