---
packages: @parcha/agentrun-harness-codex
kind: feature
---
Codex code mode: a script's calls of replay-safe tools made at once now run up to 8 at a time (`NESTED_SLOTS`), instead of one at a time behind the session's one tool slot.
A script that read 300 workspace files ran its reads one after another (each about half a second), took minutes, and the model often ended it before the reads finished. Calls of tools that may not run twice, the model's own calls and recoveries still take the one slot, as before. When the host's gate parks one of the script's calls, siblings already running may be cut short by the park; the resume tells the script each such call was started, reported no result and is safe to repeat. No call runs twice.
