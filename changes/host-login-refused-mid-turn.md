---
packages: @parcha/agentrun-serve, @parcha/agentrun-harness-claude
kind: fix
---
A Claude run on a login handed to it as an access token (`model_access`, or the server's own Claude login where each run is a user of its own) goes on when Anthropic refuses the token mid-run, for example because it expired. Before, the turn failed with "Failed to authenticate. API Error: 401". Now the run ends that CLI, asks for another token once, naming the refused one, and goes on with the same turn on the new token: no tool call is run again, and each answer is counted once. Only an HTTP 401 does this.
- A new token that is refused before the model answered on it, the same token handed again, or no answer ends the turn. On `model_access` the run's error then starts with its code (`model_login_token_refused`, `model_login_unanswered`, ...) and its reason is `harness_signin`, mid-run as at the start.
