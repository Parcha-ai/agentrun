---
packages: @parcha/agentrun-harness-codex
kind: fix
---
A Codex turn waits for a sub-agent it has just started or given more work, from the moment Codex says so and not only from the sub-agent's first sign of life. A sub-agent that does not begin within 30 seconds of the main thread's rest (`beginMs`) ends the turn failed, with its name in the error. After a restart, the main thread is told which sub-agents never began. A turn also waits until the main thread has read each answer of a sub-agent that was given more work as its turn ended; before, it could end with the later answer unread, and so could a turn in which a sub-agent left a message before its answer.
