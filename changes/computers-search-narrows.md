---
packages: @parcha/agentrun-serve
kind: fix
---
`computers_search` on `/v2/mcp` answers the calls a query matches, best first, instead of every call. A call named in the query comes first, in the query's order (`"start call release"` answers start, call and release, nothing else). Then come the calls whose title or short description has the query's words, then those whose docs or arguments have them. A call no longer matches through another call's name in its docs. With no query it still answers every call, and a query nothing matches is still refused as `not_found`.
