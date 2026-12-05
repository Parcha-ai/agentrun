---
packages: @parcha/agentrun-serve, @parcha/agentrun-import
kind: feature
---
A pane run's timeline (the console's run page, `GET /v2/runs/{id}/timeline`) shows the conversation its CLI had: your prompts, the model's answers and thinking, and every tool call with its result, including the ones the CLI ran itself, as a headless run's timeline does. Before, a Codex, pi or Claude Code pane showed only the server's own web_search and web_fetch rows. The rows come from the CLI's own transcript, which the runner already mirrors into the run's journal every 2 seconds to restore the session, so nothing new is stored and the page stays about 2 seconds behind the session. A call the runner journals itself (the pane's MCP tools) shows once, and the run's cost is still its booking. An agy pane shows what it showed before: agy keeps its state in a database that no reader reads yet. `@parcha/agentrun-import` gets `memoryFile`, which reads a session from bytes in memory as a file of them.
