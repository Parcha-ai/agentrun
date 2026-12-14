---
packages: @parcha/agentrun-serve
kind: fix
---
A media program's `media.run` on a model it names is now sent even when the catalog answer has no row for that model: an empty catalog, one still loading, or a stale listing that left the model out. Before, the run failed as `internal` with "The media program could not complete", before anything was quoted or sent. The job is priced as any fal job is: the operator's price, fal's live price for its input, else held as unpriced and booked at the charge the model gateway states (else $0). The input's file fields are staged by the input schema in fal's OpenAPI for the model where the catalog gives none. Only fal can stop such a model, and each stop now ends the run with a named `media_failed` reason:
- a catalog row that says fal retired the model ends as before, "fal's catalog has no such model, or it is retired", with nothing sent;
- fal answering 404 or 410 to the submit ends as "fal does not serve this model", with no job and no charge;
- a file in the input when neither the catalog nor fal's OpenAPI gives a schema ends retryable, "fal states no input schema for this model right now", with nothing sent.

A model with a catalog row is staged and billed exactly as before. A catalog that does not answer at all still fails as the server's own, with nothing held or sent. `media.search({ id })` is unchanged.
