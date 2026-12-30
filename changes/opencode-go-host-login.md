---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
A host can start a run of the `opencode` harness on a person's own OpenCode Go plan: `model_access` with provider `opencode`, beside `claude` and `chatgpt`. It is off until a server with a launch hook names `opencode` in `AGENTRUN_SERVE_HARNESSES`; `features.model_login_providers` then lists it.
- The key stays in the run's own process, which puts it on each request to OpenCode Go. OpenCode never has it.
- The host must hand the key's end as `expires_at`. One that is missing or more than 90 days away is refused (`model_login_expiry_too_far`). The host must also check, where the key is connected, that it is the person's own and can only make model requests.
- `AGENTRUN_LOGIN_EGRESS=required` holds OpenCode's network to the run's own model proxy and tools. A runner that can't hold it refuses the run.
- `cost.plan.on` is `opencode_go` for such a run.
