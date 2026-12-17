---
packages: @parcha/agentrun-serve
kind: feature
---
A server token can opt a trusted agent's pane into the runner's 1Password service account with `AgentRun-OnePassword: token_in_box` on `POST /v2/agents/{agent_id}/runs`. Each command gets `OP_SERVICE_ACCOUNT_TOKEN` in its environment and can use the account's full permissions. The runner masks the token in output and refuses commands if the connection is missing. Access is off by default and stops with the pane.
