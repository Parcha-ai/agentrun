---
packages: @parcha/agentrun-web, @parcha/agentrun-serve
kind: fix
---
A web request to an endpoint, mode or type with no price here is no longer refused. Under a spend cap or with none, it is held at $0, sent, and booked under its provider: at twice the cost the provider's answer says it billed (Exa's `costDollars`, Firecrawl's credits on the server's key), else at $0, with a warn line that names the provider, the path and the request's field names, never its key, URL or values. A priced request the cap has no room for is still refused. `AGENTRUN_ABSORBED_PROVIDERS` is no longer needed for this; it still keeps an absorbed provider's steps out of a run's cap. Under a spend cap, `web_search` picked as `native` on Claude Agent or Codex, whose own search the cap keeps off, now searches with Firecrawl or Parallel on a key the server holds, each request held by the cap, and never with a keyless provider. With neither key, the tool is not offered, and the reason names the keys it needs.
