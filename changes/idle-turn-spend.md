---
packages: @parcha/agentrun-serve
kind: fix
---
When you stop a turn after the model request was booked but before its answer was saved, the run list and usage report now include that booking. The conversation stays open for another message.
