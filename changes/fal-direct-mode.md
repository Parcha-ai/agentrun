---
packages: @parcha/agentrun-serve
kind: feature
---
The built-in `fal` tool runs on a self-hosted server with no model gateway: with no `AGENT_MODEL_BASE_URL` named, it sends each job straight to fal's queue with the server's own `FAL_KEY`, as with any provider, and the run's `cost.tools_usd` counts it. A server that names a gateway never reads `FAL_KEY`. A package names its agent's fal models and the price of one job of each in `tool_policy.fal.models`, which apply writes as `tool_settings.fal.models`, and an export writes them back.
