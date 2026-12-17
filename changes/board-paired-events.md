---
packages: @parcha/agentrun-serve
kind: feature
---
A paired board with microphone events enabled can report a double clap to `POST /v2/computers/events`. Set a trigger's source to `{"kind":"device","computer":"cmp-abcdefghijklmnop","event":"board.double_clap"}` using your board's id. Serve accepts only the event id, type, clap gap and peak, treats them as untrusted input and coalesces retries by event id per board and trigger. Revoked pairings cannot report events, and workspace targets cannot receive them.
