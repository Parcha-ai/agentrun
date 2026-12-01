---
packages: @parcha/agentrun-serve
kind: fix
---
A server that serves others no longer runs the opencode harness. OpenCode's plugins run on the runner's host as the runner's user, so an opencode agent now runs only on a server bound to loopback on its owner's own machine, without a public URL or the API-only profile, with its runner beside it. That server runs opencode as before.
- A server serves others when it has the API-only profile, a public URL, or a listener past loopback. A server started with `--no-runner` turns OpenCode off too, because its separate runners can't tell whom it serves.
- On such a server, a deploy, a definition's save, a template's apply, a revision made current and an inline run of an opencode agent each answer 422 `input_invalid` at `definition.harness`, reason `not_allowed`, with the reason in words. A run start of an opencode agent saved earlier answers 409 `agent_not_runnable` with the same field. A trigger firing on one starts no run and says why.
- `GET /v2/capabilities` lists opencode with `available: false` and that reason, so the console's harness picker shows it disabled.
- A runner refuses an opencode claim before OpenCode starts: no process is spawned and no scratch folder is laid. A runner beside a server refuses unless the server says it serves no one. A runner in its own process (`agentrun-serve runner`) always refuses.
- Breaking: an opencode agent on a server that serves others stops running. Move it to another harness, or run it on a loopback server on your own machine.
