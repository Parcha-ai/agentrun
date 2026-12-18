---
packages: @parcha/agentrun-serve
kind: feature
---
An agy pane run's timeline (the console's run page, `GET /v2/runs/{id}/timeline`) now shows the conversation too: your prompts, agy's answers, and each tool call with its result, as a Codex, pi or Claude Code pane's does. Before, an agy pane showed only the rows the server journals itself (the pane's MCP tool calls). agy keeps each conversation in a SQLite store rather than a transcript. The runner already copies those stores into the run's journal so it can restore the session, and the timeline now reads the latest copy in memory. Nothing new is stored, and nothing is written to disk. A call the runner journals itself still shows once, and agy's thinking stays off the timeline, as with every other CLI. While an agy pane's timeline is still empty, the console now says its steps appear a few seconds after agy takes them, as it does for the other CLIs, instead of saying the conversation stays in agy.
