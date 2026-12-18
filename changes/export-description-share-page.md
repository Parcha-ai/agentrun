---
packages: @parcha/agentrun-serve
kind: docs
---
`GET /runs/{id}/export`'s description no longer says a share page renders the bundle. Not every server that serves the route has a share page, and AgentRun Cloud has none. A self-hosted server's share page (`/share/{run}`, `--share-host`) is unchanged and documented in the serve README.
