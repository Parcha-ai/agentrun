---
packages: @parcha/agentrun-kernel, @parcha/agentrun-harness-codex, @parcha/agentrun-harness-acp
kind: fix
---
A new Codex conversation in a run starts with what was said so far: its messages, answers and calls, as a note of at most 80,000 bytes that keeps the first message and the newest. The note is the one ACP agents already get; it moved from `@parcha/agentrun-harness-acp`, which still exports it, to `@parcha/agentrun-kernel/process`.
