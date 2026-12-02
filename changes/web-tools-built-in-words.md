---
packages: @parcha/agentrun-serve, @parcha/agentrun-web
kind: fix
---
Web search and fetch are built in (web_search and web_fetch), and the words now say so instead of sending people or models to a third-party search tool. Parallel, Firecrawl and Exa stay the engines behind them, in the same order.
- Saving an agent that grants a monid endpoint which searches the web or reads its pages (`exa/search`, `exa/answer`, `exa/contents`, `exa/find_similar`, `keenable/v1/search`, a named list) beside `web_search` or `web_fetch` now gives a warning, `reason` `built_in_web`: "monid:exa/answer answers a question from a web search; web_search and web_fetch are built in, so the agent doesn't need it." The save still succeeds. The console's monid card shows the same warning before the save.
- When the keyless search is rate-limited, its words now say "Try again in a minute, or add a Parallel key in Settings → API Keys → Tool keys to search with a key." They no longer suggest adding Parallel's MCP server for search.
- `WEB_SEARCH_DESCRIPTION` and `WEB_FETCH_DESCRIPTION` now say each is the built-in search (fetch), to use rather than any third-party search (fetch) tool. The capabilities' summaries of both say what the tool is first and name the vendors as its engine.
- The console's Settings → Tools help for `auto` leads with "Built in (our web_search)" or "(our web_fetch)". Its `web_fetch` help now names Parallel's extract, which is what `auto` uses where the server holds a Parallel key; the old help said the server's own fetch. The MCP server presets for Parallel and Firecrawl come after the others, and their notes say web search is already built in.
