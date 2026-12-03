---
packages: @parcha/agentrun-serve, @parcha/agentrun-web
kind: feature
---
`web_search` and `web_fetch` take a new provider, `firecrawl`: keyed Firecrawl alone, on the run's `FIRECRAWL_API_KEY`. A host can send those calls through its own Firecrawl relay on a short-lived web token, booked at $0.
Who sees a change, and what to do:
- `firecrawl` is a new value of each web tool's `provider` and of `resolves`. With no Firecrawl key for the run it resolves to `unavailable: firecrawl picked, no FIRECRAWL_API_KEY`. Other picks, and `auto`, ask what they asked before.
- `FIRECRAWL_API_KEY` is a tool key (the new `firecrawl` row of Settings → API Keys, unlocking `web_search` and `web_fetch`). A run may carry it in `keys` (on a message too) when its revision grants either tool; otherwise it is 422 at `keys.FIRECRAWL_API_KEY`. It is cut from the timeline and logs like the other run keys, and is handed only to a run with a web tool on `firecrawl`.
- `FIRECRAWL_PROXY_BASE_URL`, set where the runner runs, is the base of the host's Firecrawl relay. With it set, the run's key must be a Firecrawl web token (`fwt1.<route id>.<route generation>.<expiry>.<job id>.<signature>`): search and scrape go to `<base>/r/<route id>/op/firecrawl_search` and `/op/firecrawl_scrape`, the token unchanged as the bearer. A Route bearer (`cfr1.`) or any other key is refused before anything is sent. Each call is booked at $0 by `firecrawl` (Firecrawl bills the connection's account), so the spend cap never holds it. Without it, the run calls Firecrawl's API on its key, priced at the key's plan.
- `@parcha/agentrun-web`: `WebConfig.ownerPaid: ["firecrawl"]` books keyed Firecrawl at $0 (`firecrawlOwnerFeeOf`, `firecrawlOwnerChargeOf`, `OWNER_PAID`); `FIRECRAWL_API_URL` is exported.
