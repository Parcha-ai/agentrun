---
packages: @parcha/agentrun-serve
kind: feature
---
EXPERIMENTAL (a Codex pane): a pane's agent can search and read the web. Before, Codex in a pane had neither tool, and the sandbox's egress allow list kept its own `curl` off most hosts.

The pane's `agentrun` MCP server offers the run's own `web_search` and `web_fetch`. The server runs both, with the same providers, public-host guard and receipts as a headless run's tools, on the claim's keys, the web keys saved in Settings among them. Each call is asked of the run's gate first, as a headless run's is: the tool settings read at the call (a deny saved since refuses it) and the run's `tool_quotas`, counted over the pane's calls in the run's journal. Every pane is given the server now, also one whose agent names no repository; `push_branch` and `open_pull_request` are still offered only with a repository. A search or a page is read beside a push, never queued behind one. Each call is journaled as a tool call that is safe to run again. A pane run resolves both tools on its plane whatever its agent grants, so an agent `agentrun codex` made, which grants none, searches with the server's default provider (Parallel where the server holds its key, otherwise the keyless one). A pane run started before this change keeps the plane it was made with until it is stopped.

Codex's own web search stays off in a pane (`web_search = "disabled"`). Codex 0.172 offers it to a code-mode model, such as the GPT-6 models a pane runs by default, only when the provider declares `supports_standalone_web_search`. It then sends each search to the provider's `/v1/alpha/search` with the whole conversation, which the run's model proxy does not serve.

Failure behavior: a call the settings deny, or one past a quota's `most`, is refused in the gate's words and never sent. A call the settings or a quota would put to a person is refused too, since a pane's call has no approval card to wait on. Each is journaled as a refused tool call.

Limits: a paid provider's fee for a search or a page (where the server holds its key) is logged on the server's receipt line but is not booked on the run's cost, since a pane has no tool ledger. A private or local address is refused on the server as `web_fetch` refuses it everywhere.
