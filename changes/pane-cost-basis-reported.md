---
packages: @parcha/agentrun-serve
kind: fix
---
A pane run's cost says `basis: reported` when the provider stated every request's cost. A pane on OpenRouter books the cost OpenRouter states in its answer's usage, which it already did, but its run used to read `estimate` whatever the provider said, because each request was booked as a whole-task aggregate. Each pane request (pi, Claude Code, Codex, agy) is now booked as a headless run's request is. A request priced from the price table is marked an estimate, and one carrying the provider's figure keeps the table's figure beside it. A pane request whose provider states no cost is booked at the price table's figure, as before, and the run reads `estimate`.
