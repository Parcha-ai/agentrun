---
packages: @parcha/agentrun-kernel, @parcha/agentrun-harness-claude, @parcha/agentrun-harness-codex, @parcha/agentrun-harness-acp, @parcha/agentrun-serve
kind: fix
---
On Claude Code, Codex, OpenCode and the ACP harnesses (Goose, Cursor, agy), a replay-safe tool call (a read) that a crash or a lapsed claim cut off before its result was saved now runs again when the run resumes, and the model reads its real result. Before, the model was told the call was interrupted with its outcome unknown, so a model that did not read the call again could end the run on an answer missing that result. pi already ran such a call again.
- A call that may not run twice (a write) is still never run again: it is answered as interrupted, as before.
- The run's record shows one row for the call, ended with the rerun's result, never interrupted.
- These harnesses' facts no longer say `rerunsStarted: false`, so the conformance suite's replay-safe rerun and bounded-restart cases now run on them. A CLI run whose tool faults on every attempt now ends failed after the restart limit (5 restarts), as a pi run does.
