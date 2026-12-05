---
packages: @parcha/agentrun-slack, @parcha/agentrun
kind: feature
---
Slack: mention an agent in a channel and its run streams into the thread. `@parcha/agentrun-slack` (the `agentrun-slack` command, run by `agentrun slack bridge`) is a bridge built on the Chat SDK's Slack adapter: a mention starts a run through a webhook trigger made with `conversation: true`, the run's text, tool steps and final answer stream into the thread, replies in the thread steer the same run (after a bridge restart too), a question is posted to answer in the thread, an approval is posted as a card that opens the run in the console, and `!stop` stops the turn. Bots, edits and Slack Connect guests are ignored, and the agent's text is escaped so it cannot ping. Its README makes the Slack app from a manifest.
