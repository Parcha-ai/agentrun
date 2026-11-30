---
packages: @parcha/agentrun-serve, @parcha/agentrun
kind: feature
---
`POST /v2/runs` and `POST /v2/agents/{agent_id}/runs` take `AgentRun-Replay-Only: true` (`replayonly/1`): the create reads the answer its `Idempotency-Key` holds and starts nothing. A caller that lost a create's answer learns whether that create started a run without sending the create again. Capabilities says a server takes it with `features.replay_only: true`.
- The body is not read (send `{}`), and nothing is checked, saved, held or started: no agent, revision, run, computer or folder.
- `202` with `Idempotent-Replayed: true`: the key's kept answer, or the run the store started under the key as it reads now (its answer lost to a restart), with its `Location`. `input` is null: the read holds no body to give back.
- The body is the run's read (`GET /v2/runs/{run_id}`): none of the launch secrets the create was handed (`mcp_auth`, `model_key`, `keys`), and their values cut from its words.
- With no run in the store under the key, `409 idempotency_in_progress` (retryable) while a create under the key is at work on any server on the store, from before its body is read until it answers. Each create sent under a key now marks itself at work in the store (one settings row, removed on every exit); a mark older than 10 minutes, left by a server that went down mid-create, counts for nothing and the next read removes it. The mark never decides the create: one the store refuses to write is logged and the create goes on unmarked (a read on another server then answers 404 until the run is in the store), one it refuses to remove is logged and counts for 10 minutes at most.
- `404 not_found` when no run was started under the key. A create that reaches the server after the read is not seen by it.
- The key is the route's and the workspace's, as the create's is: a key sent to the other create route, or in another workspace, is 404.
- `Idempotency-Key` is required with it, and any value but `true` is 400. A server without `features.replay_only` ignores the header and creates: check capabilities first.
- The generated clients and the CLI take it as each create's header: `agentrun runs start AGENT_ID` and `agentrun runs create-inline-run` with `--agentrun-replay-only true`.
