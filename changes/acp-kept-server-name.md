---
packages: @parcha/agentrun-harness-acp
kind: fix
---
A resumed Grok Build or Muse Code session can call its tools by the names it already used. Each start gave AgentRun's tool server a new name, while the session's history kept the old one. A model that copied a call from its history was refused: Grok's turn ended in `session/prompt failed: Invalid params` after three such calls, and one such call ended a Muse run with `tool_refused`. A run now keeps the first start's name, as Cursor's does, unless a config file the agent could read declares a server under it.
