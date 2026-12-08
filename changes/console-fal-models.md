---
packages: @parcha/agentrun-serve
kind: feature
---
The console's agent editor lists an agent's fal models under Tools when the agent grants `fal`, as ids alone, and offers the priced models to add from (`GET /v2/settings/fal/models`). On the model gateway those are the operator's models, each shown with the price of one job, read-only; a listed model the operator does not price is marked as refused. On a server's own fal key it offers fal's catalog of models serve prices (a featured order first, then a search by name or a category, a page at a time), each job at fal's list price for its input. The console takes no price. An agent saved with prices beside its ids shows the ids, says the prices are not used, and offers to keep the ids alone. fal's other settings for the agent (its permission) are kept.
