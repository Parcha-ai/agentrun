---
packages: @parcha/agentrun-serve
kind: feature
---
A remote MCP server's tool calls now count on `web_fetch`'s per-host budget, under the host of the server's pinned URL. The counters are the run's own (600 a minute, 6,000 an hour) and those of the run's workspace or fetch group (1,200 a minute, 12,000 an hour). A run's `web_fetch` reads and its MCP calls to the same host share them. A run in another workspace has counters of its own.
- When a call is over a minute's budget, it waits until the minute has room, for at most 60 seconds or half the call's own bound, whichever is shorter, and then goes. The wait is taken out of that bound. A call whose room won't come within the wait (usually because the hour is spent) is refused before it is sent. Its answer names the limit, the host and when it lifts. Nothing is sent, booked or marked, and the run continues. A call stopped while it waits is answered as stopped.
- A call that waited has its credential checked again when the wait ends, before its approval is spent, as it was before it waited. If the owner disconnected or replaced a `github_app` server's GitHub App during the wait (the run's token is then revoked), removed the server, or its credential stopped working, the call is refused unsent in the same words as before a wait, and its count on the budget is given back.
- Any call admitted and then refused before it leaves (its credential after a wait, its approval not given or not saved, or its address refused) gives its count on the budget back.
- A workflow that maps or loops over one server's tool faster than its budget slows down instead of failing.
- Listing a server's tools when an agent is saved, and the meter's own price read, are not counted.
- On the runner, a run's calls are counted under the claim's run and the scope the store gives it, the same as its `web_fetch` reads. When the scope can't be read, the call is refused unsent, and the scope is read again on the next call.
- A wait or refusal is logged once per lift as `mcp_call_budget`, with the run, the scope, the window, the limit, when it lifts and whether the call `waits` or was `refused`. The host is never logged. It is kept apart from `web_fetch_budget`: on a counter the two share, each event still logs its first line per lift, whichever came first.
