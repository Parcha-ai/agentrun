---
packages: @parcha/agentrun-kernel, @parcha/agentrun-harness-claude, @parcha/agentrun-serve
kind: fix
---
On pi and OpenCode, a person's stop now lets go of a host tool call that ignores it at `HOST_CALL_STOP_MS` (20 seconds), as Codex and ACP already did, and the run ends stopped. Before, the stop ran into the run loop's own 30-second bound and the run ended failed ("a tool call ignored its abort"). Claude's tool server now answers such a call at the same bound too, so its turn ends there even where the CLI is still waiting on the answer. A call that settles within the 20 seconds is still waited for, so a paid call's read-back is booked once, as before; a figure that comes later is absorbed, never billable. The log keeps the kernel's interrupted outcome for a call that was let go, and on pi its trace span ends interrupted, not as a tool error. `@parcha/agentrun-kernel` exports `letGoAfter` and `LET_GO_TEXT` for a harness that answers such a call itself.
