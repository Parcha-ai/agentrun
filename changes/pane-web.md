---
packages: @parcha/agentrun-serve
kind: feature
---
EXPERIMENTAL (a Codex pane): a pane's agent can search and read the web. Before, Codex in a pane had neither tool, and the sandbox's egress allow list kept its own `curl` off most hosts.
- Search is Codex's own live web search, OpenAI's hosted tool. The session's config turns it on (`web_search = "live"`), and the session's policy passes exactly the tool Codex sends for it, where before it dropped it. The search runs at the provider, so the sandbox's allow list does not apply. Its fee is priced on the run (`withWebSearches`).
- Reading a page is the run's own `web_fetch`, offered by the pane's `agentrun` MCP server. The server reads the page, with the same public-host guard, providers and receipt as a headless run's `web_fetch`, on the claim's keys. Every pane is given the server now, also one whose agent names no repository; `push_branch` and `open_pull_request` are still offered only with a repository. A page is read beside a push, never queued behind one, and each call is journaled as a tool call that is safe to run again.

Limits: a paid provider's fee for a page (Parallel's extract, where the server holds its key) is logged on the server's receipt line but is not booked on the run's cost, since a pane has no tool ledger. A private or local address is refused on the server as `web_fetch` refuses it everywhere.
