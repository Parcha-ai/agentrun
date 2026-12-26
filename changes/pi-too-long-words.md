---
packages: @parcha/agentrun-serve
kind: fix
---
When a provider refuses a pi request because the conversation is longer than its model takes, the run summarises the older part and goes on. The person now reads that in plain words, in the timeline, in an attached terminal and in the answer of a subagent it happens to. Until now all three showed the provider's raw error. The timeline's row keeps the provider's status before those words, so a failed run's error still carries it. The journal keeps the provider's words.
