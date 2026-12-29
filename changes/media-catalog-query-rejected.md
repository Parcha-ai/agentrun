---
packages: @parcha/agentrun-serve
kind: fix
---
A media call whose catalog read is rejected as a bad query (a 400 or 422, such as a paging cursor the catalog no longer takes or a search field it does not accept) now ends as its own named, non-retryable reason, `catalog_query`. Before, it ended as `catalog_refused`, whose words send the reader to the operator to check the run's media access. The message reads "The model catalog rejected this call's query: a paging cursor it no longer takes, or a search field or model id it does not accept. Nothing was sent or charged for this call. Start paging again from the first page without a cursor, or check the search fields and the model id." This applies to `media.list`, `media.search` and `media.run`. A 408 from the catalog stays retryable as `catalog_unavailable`, now pinned by a test.
