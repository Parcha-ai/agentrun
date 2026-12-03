---
packages: @parcha/agentrun-serve, @parcha/agentrun-kernel
kind: feature
---
A run's budgets take an allowance for `monid` (`limits.allowances[].provider`). Each call of a granted monid endpoint (`monid:<provider>/<endpoint>`) is charged by `monid`, so it draws monid's allowance first, then the run's pool, and one neither covers is refused before it is sent (`spend_cap_reached`, naming monid). `GET /v2/capabilities` lists it in `budgets.tool_providers` (`["fal", "monid"]`); a caller should send a monid allowance only to a server that lists it, since an older one refuses it with `422 not_an_option`. A run on its own model key leaves monid out of that key on both sides: its budget leaves out monid's allowance, and the cap's key check (the kernel's new `offModelKey`) leaves out what monid spent and holds, as it now does for computer and browser time, since none of them is billed on the model key.
