---
packages: @parcha/agentrun-serve
kind: fix
---
An agy request on OpenRouter that runs to its end is now booked at what OpenRouter charged for it, the cost OpenRouter states in the answer's usage, instead of serve's price-table estimate. The translation onto Gemini's API dropped that figure, so every completed agy request was booked at the table price and marked an estimate, and an agy run's cost read `estimate` even when every request carried OpenRouter's charge. The translation now passes the stated cost on as the Claude Code and Codex translations already do, by the same rule for a person's own provider key. The table's price is kept beside it. A request whose answer states no cost is booked at the table price as before.
