---
packages: @parcha/agentrun-serve
kind: fix
---
`POST /v2/templates/{name}/apply` now refuses `""` for a parameter that has a default, instead of silently using the default. The refusal is a 422 at `parameters.<name>` with reason `too_short`: "parameters.words is empty: give it a value, or leave it out to take its default (200)". Leaving the parameter out still takes its default. A required parameter given `""` is still reported `missing`. A parameter with no default given `""` is still treated as left out, so a package can say what blank means (kyb's `jurisdictions_of_interest`: "Empty: none"). Upgrading: a client that sent `""` for a parameter with a default, expecting the default, now gets a 422; leave the field out instead. The console's apply form already leaves blank optional fields out.
