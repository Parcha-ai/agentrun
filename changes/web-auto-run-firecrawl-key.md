---
packages: @parcha/agentrun-serve
kind: feature
---
`web_search` and `web_fetch` on `auto` (or with no provider picked) use a Firecrawl key the run carries in `keys.FIRECRAWL_API_KEY` first, as they would use one the server holds, so a host that hands each run its own Firecrawl token needs no `FIRECRAWL_API_KEY` on the server. A tool's `why` now names it as the run's own key, where it said "your Firecrawl key (server)". The OpenAPI document's `auto` and `keys` descriptions say so. Nothing else changes: an explicit pick (`parallel`, `exa-keyless`, `firecrawl-keyless`, `native`, `off`, `kernel`) resolves as before whatever key the run carries, a run with no Firecrawl key still resolves to Parallel on the server's key and otherwise to keyless Firecrawl, and capabilities with no run still describe the server's keys only.
