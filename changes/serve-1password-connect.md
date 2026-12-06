---
packages: @parcha/agentrun-serve, @parcha/agentrun
kind: feature
---
Connect a 1Password service account: save its token in Settings → API Keys (the new 1Password row, under Vaults), set `OP_SERVICE_ACCOUNT_TOKEN` where the server starts, or run `agentrun secrets connect 1password` (or `agentrun-serve secrets connect 1password`) on the server's host with the token on stdin.
The token is checked by signing in before it is kept, sealed in the store like every saved key, and never handed to a run. This change only connects it: later changes resolve `op://` references from it.
- The server reads 1Password through the official SDK (`@1password/sdk`, MIT), loaded only once a token is saved or set. A server with no 1Password never loads it.
- The host command opens the store as the server does, so it refuses a store a running server holds: with the server up, connect 1Password in the console. The API token still writes no secret.
- `AGENTRUN_1PASSWORD_FAKE=<fixture.json>` answers from a fake 1Password with the SDK's own shapes and errors, for tests and local trials with no vault.
