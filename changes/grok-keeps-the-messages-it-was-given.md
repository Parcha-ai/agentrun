---
packages: @parcha/agentrun-harness-acp, @parcha/agentrun-kernel
kind: fix
---
When Grok summarizes a conversation near its model's window, the summary carries the messages the session was given, word for word from the session's own record: the first one and each later one the person wrote, up to 60,000 bytes, the first and the newest kept before the others, and what is left out is said. A message the host or somebody else wrote is not among them: the ACP adapter records who wrote a message (`send`'s `origin`) with it.
