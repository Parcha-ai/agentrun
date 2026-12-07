---
packages: @parcha/agentrun-serve
kind: feature
---
`DELETE /v2/caller` (caller/1) revokes the API key that carries the request, as its owner's revoke in the console does: 204, and the next request with the key is 401. `agentrun logout` sends it with the key it kept. Only a key made in the console is revoked this way. A signed-in session is 403 `forbidden`, since it ends when its person signs out. The server's own token is 409 `key_set_by_server`, since it is changed where the server is started. Neither changes anything. `capabilities.features.caller_revoke` says a server serves the route.
