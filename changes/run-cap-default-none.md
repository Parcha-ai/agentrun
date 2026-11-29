---
packages: @parcha/agentrun-serve, @parcha/agentrun
kind: docs
---
The contract's `RunCreate.max_cost_usd` now says what the server does: a run's cap defaults to its definition's `max_cost_usd`, else none. It said "else the effort default", but no effort default cap exists, and a run started with no cap on the run or its definition runs uncapped, as the MCP tool's description already said. A hosted install may apply its own default cap, and the run read names it in `cost.cap_usd`. The `agentrun` CLI's `--max-cost-usd` help and its skill reference carry the same words.
