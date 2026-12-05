---
packages: @parcha/agentrun-serve
kind: feature
---
A host's Firecrawl relay can carry its own Firecrawl key: serve books a relayed call under `firecrawl` at Firecrawl's credits when the run's token is a platform token (`fwp1`), and at $0 when it is the run owner's own (`fwt1`).
Who sees a change, and what to do:
- With `FIRECRAWL_PROXY_BASE_URL` set, a run's `FIRECRAWL_API_KEY` may now be a platform token, `fwp1.<route id>.<route generation>.<expiry>.<job id>.<signature>`, the shape of a web token (`fwt1.`) with its own prefix. It is relayed exactly as a web token is: search and scrape to `<base>/r/<route id>/op/firecrawl_search` and `/op/firecrawl_scrape`, the token unchanged as the bearer, no redirect followed.
- A call on a platform token is priced as keyed Firecrawl on a key the host pays for: its credits at the plan price, a search 2 and a scrape 1, booked under `firecrawl`. `AGENTRUN_ABSORBED_PROVIDERS` decides whether a run's cap and allowances hold it: a server that names `firecrawl` books each charge and never holds it against the cap; with the variable unset, the cap holds it as it holds Parallel on a server's key.
- A web token (`fwt1.`) is unchanged: Firecrawl bills the run owner's account, and each call is booked at $0. Any other key, a near miss of either prefix (`fwp2.`, `fwt2.`) among them, is still refused before anything is sent.
