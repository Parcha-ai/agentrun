---
packages: @parcha/agentrun-serve
kind: feature
---
An MCP server's saved headers may hold 1Password references (`op://vault/item/field`, or `op-env://<environment>/<VARIABLE>` for a 1Password Environment), alone or after `Bearer `. The server keeps the references and resolves them where they are sent: for the save's or preview's listing, and in each run's claim, with the connected service account.
- Values live in the runner's memory for the claim alone, read again after 5 minutes, and are cut from the run's journal and timeline. Each header's grant or refusal shows on the run's timeline by name only.
- A token 1Password refuses, or 1Password out of reach, drops every value the claim holds and refuses the server's calls unsent, naming each header.
- Only the owner's session saves a reference, on a headers or bearer server. The API token, workspace servers, per_run and github_app servers, and a run's `mcp_auth` are refused one.
