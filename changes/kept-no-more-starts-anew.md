---
packages: @parcha/agentrun-harness-acp
kind: fix
---
A conversation too long for its agent's session to be kept starts a new session with the conversation so far, instead of asking the agent for a session it no longer has, which Antigravity answered by failing the next message. What a new session is told is held to 80,000 bytes: the first message and the newest messages and calls, with the number left out.
