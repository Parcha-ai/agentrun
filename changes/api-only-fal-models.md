---
packages: @parcha/agentrun-serve
kind: fix
---
An API-only server (`AGENTRUN_API_ONLY=1`) serves `GET /v2/settings/fal/models` (`listFalModels`) to its own token, as it serves the price of a fal job (`quoteFalJob`). The backend in front of it lists only the fal models a job of can be priced, instead of falling back to fal's whole catalog, where a model serve can't price is offered and then refused per job. Read-only and stores nothing; never in a workspace, as the quote is not.
