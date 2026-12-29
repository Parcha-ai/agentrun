---
packages: @parcha/agentrun-serve, @parcha/agentrun-client, @parcha/agentrun-harness-codex
kind: feature
---
`AGENTRUN_LOGIN_EGRESS=required` now holds the network of Codex too, on a run on a ChatGPT login its host supplies (`model_access` provider `chatgpt`). Codex and everything it starts run in `agentrun-jail`'s network-only jail and reach one thing, the run's own model proxy: no other host, OpenAI's included, no UDP or DNS, nothing listening. It needs Linux 6.7 or newer and an `agentrun-jail` of this release.
- The run's tools work as before: MCP servers, the computer and the web tools are called by the run's own process, and Codex's own web search runs at OpenAI, inside the model request.
- Each runner says whether its jail holds Codex, apart from the Claude CLI. While one can't, or a server set `required` has a runner that has not said so, `features.model_login_providers` leaves `chatgpt` out and a start is a retryable 503 (`details.reason` `model_login_egress`). A runner that can't hold it refuses the run at its claim. Codex never starts without the jail.
- A Claude login's run, and a Codex run on a model key, run as before.
- `@parcha/agentrun-harness-codex`: a `provider` takes `egress: { jail }`; `verifyCodex` and its kin take `{ start: false }`, which rests on the pinned sha256 and never starts Codex; and `/facts` exports `CODEX_PANE_FLAGS`, the jail's flags for it.
- `agentrun-jail pane --network-only` takes `--hold-stops`: the pane outlives a SIGTERM or SIGHUP until its caller has gone.
