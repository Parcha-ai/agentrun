---
packages: @parcha/agentrun-serve
kind: feature
---
An API-only server (`AGENTRUN_API_ONLY=1`) now serves the held computers' routes, so a backend in front of it can hold computers for its users' code: `GET /v2/computers/providers`, `POST`, `GET` and `DELETE /v2/computers/held[/{id}]`, a computer's `call`, `exec`, `exec/{process_id}`, `push` and `ports`, and `GET` and `DELETE /v2/computers/volumes[/{name}]`. Each runs on the operator's provider keys, which no route there saves, tests or reads; the MCP endpoint and the settings routes stay refused. In a workspace (the `AgentRun-Workspace` header), each is that workspace's own: another workspace's computer reads as one no computer has, with the same 404, and nothing of it is touched; a list holds the workspace's own alone.

A held computer's named volumes (`needs.volumes`) are now mounted as its run's workspace's, as the held routes already listed and deleted them. Before, the runner mounted every held computer's volumes as the server's own, whatever workspace started it, so two workspaces that named the same volume mounted one volume, and a workspace's delete missed it. A held computer started outside a workspace still mounts the server's own.
