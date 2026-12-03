---
packages: @parcha/agentrun-serve
kind: feature
---
A run's budgets take an allowance for `fal` (`limits.allowances[].provider`). Each job the built-in `fal` tool makes is charged by `fal`, so it draws fal's allowance first, then the run's pool, and one neither covers is refused before it is sent (`spend_cap_reached`, naming fal). `GET /v2/capabilities` lists the paid tools whose provider an allowance may name in `budgets.tool_providers` (`["fal"]`). A caller should send a fal allowance only to a server that lists it: an older one refuses it with `422 not_an_option`.
