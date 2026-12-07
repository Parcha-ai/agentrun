---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: breaking
---
`routeComputer` judges a conformance pass's age against the table's newest measurement, not the clock: pass `{ maxAgeDays }` and drop `now`; a row with no pass is offered last instead of skipped.
Who breaks: a caller of `routeComputer` that passes `RouteOptions.now`; remove it. A pass now counts when it is within `maxAgeDays` of the newest `measuredAt` in the table passed in, so the shipped `ROUTE_TABLE` ranks the same however long after its sweep a server runs (before, every measured provider dropped out 14 days after the table's date and only unmeasured ones were offered). A pass more than `maxAgeDays` before that is still skipped. A row the sweep measured with no pass is now a pick, after every unmeasured one, carrying its reason in `demoted`. The MCP tool `computers_providers` adds `age_days` to each pick (whole days since its `measured_at` on the server's clock, `null` for an unmeasured one), which never reorders or removes a pick, and `demoted` (the reason, or `null`).
