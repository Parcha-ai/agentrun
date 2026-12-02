---
packages: @parcha/agentrun-serve, @parcha/agentrun-web
kind: feature
---
`web_search` and `web_fetch` on `auto` now ask Firecrawl first: Firecrawl on the run's own `FIRECRAWL_API_KEY`, then keyless Firecrawl, then Parallel where the server holds its key, then keyless Exa (`web_search`) or the guarded direct fetch (`web_fetch`). A run carries the key in `keys`, the run owner's own Firecrawl account: its requests are booked at $0 by `firecrawl`, so the cap never holds or fits them.
Who sees a change, and what to do:
- `auto` resolves to `firecrawl` (a new value of `resolves`) for both tools, where it resolved to `parallel` on a server holding a Parallel key and to `firecrawl-keyless` otherwise. A server with a Parallel key no longer searches Parallel first on `auto`: keyless Firecrawl answers first, and Parallel answers when Firecrawl fails or is held. To keep Parallel alone, pick `parallel` for the tool. Explicit picks (`parallel`, `firecrawl-keyless`, `exa-keyless`, `kernel`, `native`) ask what they asked before.
- `FIRECRAWL_API_KEY` is a tool key (the new `firecrawl` row of Settings → API Keys, unlocking `web_search` and `web_fetch`). A run may carry it in `keys` when its revision grants either tool; otherwise it is 422 at `keys.FIRECRAWL_API_KEY`. It is cut from the timeline and logs like the other run keys. A key the server holds (environment or saved) is priced at the plan, as before.
- `AGENTRUN_FIRECRAWL_API_URL`, set where the server or runner starts, is the base keyed Firecrawl's requests go to (`<base>/v2/search`, `<base>/v2/scrape`, the key as a bearer token). It must be https, or plain http to this machine's loopback; any other value stops the start, naming the variable. Unset, requests go to `https://api.firecrawl.dev`.
- A 401 from keyed Firecrawl refuses the key for the rest of the run; a 402 or a 429 holds it, and the next provider in the order answers. Each call's receipt lists the providers asked, in order.
- A run whose order holds Parallel anywhere (now `auto` on a server with a Parallel key) is handed the Parallel key.
- `@parcha/agentrun-web`: `WebConfig.ownerPaid: ["firecrawl"]` books keyed Firecrawl at $0 (`firecrawlOwnerFeeOf`, `firecrawlOwnerChargeOf`, `OWNER_PAID`); `FIRECRAWL_API_URL` is exported.
