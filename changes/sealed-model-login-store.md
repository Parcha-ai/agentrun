---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
A host can keep one sealed model login per connection at a reserved place on the workspace's own disk (EXPERIMENTAL): `PUT`, `GET` and `DELETE /v2/workspace/disk/model-logins/{connection_id}`, where `capabilities.features.model_login_store` is true (the server keeps workspace disks). The body is the host's ciphertext, 1 byte to 64 KiB (`capabilities.limits.sealed_model_login_max_bytes`), kept byte for byte; the server holds no key to it and never opens it. A write replaces the object whole and answers its `version`, the bytes' SHA-256, which is also the `ETag`; `If-Match` on a write or a delete refuses another version with 412 `version_mismatch`; a delete of none is 204.
Only the server's own token, sent for no person, may call them: a key made in the console, a signed-in page and a token sent with `AgentRun-Caller` are 403 `model_login_store_server_token`. The disk's file routes, its MCP tools and a pane's `desk_write` refuse the reserved folder for every verb, however its name is spelled.
Send ciphertext alone. A pane mounts the whole disk read-only at `/ws`, and a runner can overwrite an object or put an older one back, so name the workspace, person, provider, connection, generation and version in the seal's authenticated data and check them on opening.
- A `/v2/workspace/disk/files` call on a workspace with no disk still answers 404 `not_found`, now with `details.reason` `no_workspace_disk`.
