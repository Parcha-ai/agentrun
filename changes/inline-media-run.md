---
packages: @parcha/agentrun-serve
kind: feature
---
A backend can start a media program in a workspace without naming or saving an agent. Check `features.inline_media_program`, then send the program, input, run key, reserved run ID and cap to `POST /v2/runs/media` with an idempotency key. Read the run and its usage by ID. Reuse the same key with `AgentRun-Replay-Only: true` to check a start whose answer was lost.
