---
packages: @parcha/agentrun-harness-claude
kind: feature
---
A Claude Agent session can take clients: a person's stock `claude` terminal UI, through the host's socket, sees and continues the same run as the console. Make the adapter with `attach: true` and each session gets `attach(client, door)`. A client is sent the conversation from the journal's transcript (no drive needed), then each message the CLI emits, whole: no stream events, no system messages, no cost of the CLI's own. A client's `user` event goes through the host's `door` (the run's own message queue) under the client's id (a UUID no message has; else a new one), so the drive places and runs it as any turn; `interrupt` is the host's interrupt; every other control request is refused. `send(text, { id })` keeps a client's id on a session made with `attach`. A session made without `attach` behaves as before. Design: `docs/claude-attach.md`.
