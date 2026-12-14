---
packages: @parcha/agentrun-serve
kind: fix
---
A media program's own catalog calls now end with a named, retryable `media_failed` reason instead of `internal`:
- `media.search({ id })` while the catalog is still loading and has no row for the model ends as "The model catalog is still loading and has no entry for this model yet, so nothing was sent or charged". Before, it failed as `internal` with "The media program could not complete". A loaded catalog with no row for the model still ends as "fal's catalog has no such model, or it is retired".
- `media.list` and `media.search` against a catalog that does not answer (an error or an unreadable page) end as "The model catalog did not answer, so nothing was sent or charged", as `media.run` already does.
