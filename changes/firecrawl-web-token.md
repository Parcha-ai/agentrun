---
packages: @parcha/agentrun-serve, @parcha/agentrun-web
kind: feature
---
A host can send a run's keyed Firecrawl calls through its own Firecrawl relay on a short-lived web token, booked at $0.
Who sees a change, and what to do:
- `FIRECRAWL_PROXY_BASE_URL`, set where the runner runs, is the base of the host's Firecrawl relay. With it set, the run's `FIRECRAWL_API_KEY` must be a Firecrawl web token (`fwt1.<route id>.<route generation>.<expiry>.<job id>.<signature>`): search and scrape go to `<base>/r/<route id>/op/firecrawl_search` and `/op/firecrawl_scrape`, the token unchanged as the bearer, no redirect followed. A Route bearer (`cfr1.`) or any other key is refused before anything is sent. Each call is booked at $0 by `firecrawl` (Firecrawl bills the connection's account), so the spend cap never holds or fits it. Unset, nothing changes: keyed Firecrawl calls Firecrawl's API on its key, priced at the key's plan.
- `@parcha/agentrun-web`: `WebConfig.ownerPaid: ["firecrawl"]` books keyed Firecrawl at $0 (`firecrawlOwnerFeeOf`, `firecrawlOwnerChargeOf`, `OWNER_PAID`); `FIRECRAWL_API_URL` is exported.
