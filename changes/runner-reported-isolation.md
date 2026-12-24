---
packages: @parcha/agentrun-serve
kind: fix
---
A server started with `--no-runner` takes `model_access` when its runners run each run as a user of its own. Before, it judged by its own process, which has no run helper, so it always refused (422 `model_login_isolation`) and said `features.model_login: false`. Now each runner says how it keeps runs apart, and the server goes by every live runner that claims.
- One runner that runs its runs as one user still refuses the start (422). One that has not said, such as a runner of an earlier build, refuses it with a retryable 503, so update the runners too. While no runner is there the run queues, and the runner that claims it checks its own isolation first, as before.
- `run_isolation` in `GET /v2/capabilities` on such a server is now its runners' too. A server with a runner beside it answers as before.
