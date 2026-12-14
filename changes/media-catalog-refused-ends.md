---
packages: @parcha/agentrun-serve
kind: fix
---
A media call whose catalog read is refused now ends as its own named, non-retryable reason, `catalog_refused`. Before, it ended as the retryable `catalog_unavailable`, whose words say to run again in a minute. This covers a run with no media key or gateway route, a 401, 403 or other refusal, and a catalog answer larger than the call takes. The message reads "The model catalog refused this call: the run has no media access, or the catalog's answer could not be taken. Nothing was sent or charged for this call. Ask the operator to check the run's media access." `catalog_unavailable` now covers only a catalog that does not answer for now: no connection or a timeout, a 5xx, 408 or 429, or an unreadable page. This applies to `media.list`, `media.search` and `media.run`.

"fal does not serve this model" (`model_unserved`) now says that nothing was charged for this call, as the other media ends do.
