---
packages: @parcha/agentrun-serve
kind: fix
---
A run that its host's model login stopped (a reached plan limit, a refused token), and whose next message then failed it before the turn began, says why it failed. Before, `error` on `GET /runs/{run_id}` still gave the earlier stop's reason, for example `model_login_plan_limit` where the host had refused the login (`model_login_refused`).
