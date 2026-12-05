---
packages: @parcha/agentrun-serve
kind: feature
---
A run's start can name a fetch group in the `AgentRun-Fetch-Group` header, so a backend's tenant's runs on the backend's own agents share one `web_fetch` budget per host with each other and with the tenant's workspace of the same name.
- Taken on `POST /agents/{agent_id}/runs` and `POST /runs` alone, from a server token, without `AgentRun-Workspace`, in a workspace's form (1 to 128 letters, digits, `:`, `.`, `_` or `-`). Anywhere else, or malformed, it is `400 bad_request` before the request is served.
- It scopes nothing: the run is in no workspace, and reads, lists and answers as before.
- A grouped run's refused read says "this account's runs together"; a workspace run's still says "this workspace's runs together", on the one counter they share.
- The run keeps it in `runs.fetch_group`. Postgres migration 0040 adds the column and nothing else; a runner of an earlier build still opens the store. On SQLite the server adds the column at open, and a runner of this build waits for it.
- An `Idempotency-Key` replay answers the first run whatever group it names.
- `GET /capabilities` says `features.fetch_budget: {"header": "AgentRun-Fetch-Group", "groups": true}`. A server of an earlier build ignores the header.
