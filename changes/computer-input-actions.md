---
packages: @parcha/agentrun-serve
kind: fix
---
`computers_call` shows how to write desktop input actions and suggests tap and swipe on phones. A failed `input.actions` batch sets `isError`, reports the action index, reason and completed count, and keeps the computer response in `structuredContent` up to the 64 KiB limit.
