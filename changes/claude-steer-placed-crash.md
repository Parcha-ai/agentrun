---
packages: @parcha/agentrun-harness-claude, @parcha/agentrun-serve
kind: ci
---
The conformance case `steer-placed-crash` now runs for the claude-agent subject, which keeps a CLI's record. The stand-in SDK (`@parcha/agentrun-harness-claude/testing`) hands the message a resumed session is given to a `reply` that reads a result back as that turn's steer, so a steer placed again after a lost runner gets its scripted answer.
