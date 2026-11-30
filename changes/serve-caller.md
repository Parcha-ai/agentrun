---
packages: @parcha/agentrun-serve
kind: feature
---
New route `GET /v2/caller` (`caller/1`) says who opened a request: `{kind, key, workspace}`, closed. Capabilities says a server serves it with `features.caller: true`.
- `kind` is one of `workspace_key`, `personal_key`, `session`, `server_token` and `oauth_grant`. This server makes three: a signed-in console page is `session`, a key made in the console is `workspace_key`, and a token the server started with is `server_token`. It never answers `personal_key` or `oauth_grant`.
- `key` is the key's id and name as the console lists them, or a server token's configured id (an `AGENTRUN_TOKENS` entry's id, else `default`) as both. It is null for a session. No part of a key or token is answered: no prefix, suffix or hash.
- `workspace` is the workspace the request acts in once the server has taken its `AgentRun-Workspace` header, else null. It is never null for a `personal_key`, which a backend that makes one answers with its person's own workspace. A header the server refuses on other routes is refused here the same way.
- The answer is read from the request's credential every time and sent `no-store`. No credential, or one the server does not take, is 401.
- The route is served on an API-only server and inside a workspace. It gets no CLI command or client method yet. `agentrun whoami` reads it once both backends serve it.
