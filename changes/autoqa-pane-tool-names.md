---
packages: repo
kind: ci
---
The pane autoqa (`scripts/autoqa/panes`) now knows the agy and Claude Code panes' tools by the names they have. Both CLIs get their file tools from the session's files server, `agentrun_files`, so agy shows `McpAgentrunFilesRead` and Claude Code `mcp__agentrun_files__read`. The harness asked for a `sandbox` server, so `pane_tools/offers_*` failed even when the tools were there. A web call that agy's screen shows as `McpAgentrunWebFetch` is now counted as a `web_fetch` call, as are `web_search` and `push_branch`. Before, `web_fetch/journaled_server_side` saw 0 calls beside the journal's rows. `tools/tools_journaled` is now reported for these two kinds as a skip that says why: a pane's sandbox calls belong to its CLI and are kept in the CLI's own conversation, not in the run's journal. Before, it failed on every run.
