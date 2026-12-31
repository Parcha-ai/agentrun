---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
Single-run reads (`GET /runs/{run_id}`, `POST /runs/{run_id}/archive`, and `POST /runs/{run_id}/unarchive`) include an optional `archived_with` field (`"run"`, `"agent"`, or `"both"`, marked `x-agentrun-serve: archivedwith/1`) whenever `archived_at` is set, telling callers whether to unarchive the run, its agent, or both. It is computed from the same snapshot as `archived_at` and omitted from run lists, exports, shares, webhooks, and MCP tool answers.
