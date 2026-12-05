---
packages: @parcha/agentrun-decisions
kind: feature
---
`openrouterProvider` now lists the Decisions models in OpenRouter's public catalog. `listedModels()` returns the ids from the last successful read and never waits or sends a request; before a read succeeds it returns undefined. `readCatalog()` starts that read, or joins the one in progress, and returns the ids, or null when the catalog can't be read. Listing and `priceOf` share one read, so listing a model and pricing it cost a single catalog request.
