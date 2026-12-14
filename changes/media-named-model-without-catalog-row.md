---
packages: @parcha/agentrun-serve
kind: fix
---
A media program's `media.run` on a model it names is now sent even when the catalog answer has no row for that model: an empty catalog, one still loading, or a stale listing that left the model out. Before, the run failed as `internal` with "The media program could not complete", before anything was quoted or sent. The job is priced as any fal job is: the operator's price, fal's live price for its input, else held as unpriced and booked at the charge the model gateway states (else $0). The input's file fields are staged by the input schema in fal's OpenAPI for the model where the catalog gives none. A model with a catalog row is staged and billed exactly as before, and `media.search({ id })` is unchanged. Each way such a run can still stop now ends with a named `media_failed` reason, never `internal`:
- a catalog row that says fal retired the model ends as before, "fal's catalog has no such model, or it is retired", with nothing sent;
- the model gateway answering a submit with its `fal_not_served` refusal (404 or 410) ends as "fal does not serve this model", with no job and no charge. Any other 404 stays the server's own "Media submission refused";
- a file in the input when neither the catalog nor fal's OpenAPI gives a schema ends retryable, "fal states no input schema for this model right now", with nothing sent;
- a catalog that does not answer at all (an error or an unreadable page) ends retryable, "The model catalog did not answer, so nothing was sent or charged", with nothing held. Before, this was `internal`.
