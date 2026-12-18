---
packages: @parcha/agentrun-serve, @parcha/agentrun-client, @parcha/agentrun
kind: feature
---
A server token can opt a trusted agent's pane into the runner's 1Password service account with `AgentRun-OnePassword: token_in_box` on `POST /v2/agents/{agent_id}/runs`. The generated clients accept this optional header. Codex panes reject the opt-in. Each command gets `OP_SERVICE_ACCOUNT_TOKEN` in its environment and can use the account's full permissions. If the account changes while fetching named keys, the runner retries the whole grant once and refuses the command if it changes again. A disconnect or rotation between lookup and dispatch stops the command before it starts. The timeline records grants when the sandbox is sent the values. The runner masks the token and named grants across output streams, including base64, base64url and hex. Access defaults off. Disconnecting blocks new grants. Rotate the token at its source to invalidate copies already in the box.

An opted-in pane reads named keys alongside its 1Password connection. If the account rotates during startup, the runner masks each token used to read those keys. If the connection or a named key cannot be read or startup reads take longer than ten seconds, the run returns a retryable error before the coding CLI starts.

If a claim fails after a command is sent, the bridge requests cancellation and waits at most 250 ms for cleanup. The sandbox shell for Claude Code and agy preserves the bridge's warning when a command may have run. Check the command's effects before retrying.
