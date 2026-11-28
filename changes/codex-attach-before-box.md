---
packages: @parcha/agentrun-serve
kind: feature
---
EXPERIMENTAL (`hold_tui: "codex"`): a held run's Codex session now starts before its sandbox is made, rather than after the sandbox, its tools and the run's session. The TUI attaches and draws at once, and only its thread waits for the box. Its model requests wait for the run's booking, and the hold's count starts with the session. The run's model route and secrets are now read before its computer is made, so a run whose model cannot be routed fails before a computer is made for it.
- Failure behavior: a sandbox that is never made, or a computer that is not a sandbox, stops the session. Its TUI's connection ends, and the run fails or goes on in its own words. A session the run never takes (its hold not waiting) is stopped at the claim's release, before its computer goes.
