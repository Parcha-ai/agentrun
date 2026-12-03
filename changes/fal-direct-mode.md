---
packages: @parcha/agentrun-serve
kind: feature
---
The built-in `fal` tool runs on a self-hosted server with no model gateway: with no `AGENT_MODEL_BASE_URL` named, it sends each job straight to fal's queue with the server's own `FAL_KEY`, as with any provider, and the run's `cost.tools_usd` counts it. Each such job is held and booked at fal's list price for its own input (its unit price from fal's pricing API, its units from the input, as a fal MCP server's jobs are priced), and one whose price can't be worked out from its input is refused unsent. A job fal bills by its input media's length is priced from that media only when it is on fal's own storage (fal.media), which serves the same file to fal as to the server. A server that names a gateway never reads `FAL_KEY`. A package names its agent's fal models and the price of one job of each in `tool_policy.fal.models`, which apply writes as `tool_settings.fal.models`, and an export writes them back.
