---
packages: @parcha/agentrun-serve
kind: feature
---
A run's budgets take an allowance for `monid` (`limits.allowances[].provider`). Each call of a granted monid endpoint (`monid:<provider>/<endpoint>`) is charged by `monid`, so it draws monid's allowance first, then the run's pool, and one neither covers is refused before it is sent (`spend_cap_reached`, naming monid). `GET /v2/capabilities` lists it in `budgets.tool_providers` (`["fal", "monid"]`); a caller should send a monid allowance only to a server that lists it, since an older one refuses it with `422 not_an_option`. A run's model-key budget leaves monid's allowance out, as it does computer and browser time's: monid's calls go out on the server's monid key, never the model key.
