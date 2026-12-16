---
packages: @parcha/agentrun-kernel, @parcha/agentrun-harness-codex, @parcha/agentrun-harness-acp, @parcha/agentrun-harness-claude, @parcha/agentrun-serve
kind: fix
---
A stop of a run with a host tool call still running now waits for that call to settle, on every harness, for at most `HOST_CALL_STOP_MS` (20 seconds, exported by `@parcha/agentrun-kernel`). A paid call told to stop reads back what its provider charged before it settles (a monid run is read for up to 15 seconds after its stop), and its charge is booked before the run ends. Before, Codex ended without waiting for it, and ACP, Claude and OpenCode waited at most 5 seconds, so such a call could end unbooked, absorbed with no receipt. A stop with no call running still ends at once, and a call that ignores its stop is let go at the bound. Computer time runs on while the stop waits, and it is booked once, through the run's end.
