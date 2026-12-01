---
packages: @parcha/agentrun-serve
kind: breaking
---
A server that serves others, including a self-hosted split tier (a runner in its own process or on its own machine), now drops opencode, goose, cursor and agy (`antigravity`) by default when `AGENTRUN_SERVE_HARNESSES` is unset. Setting the variable to a list that names them restores them. The default-drop refusal text names the variable but never its value.
- `AGENTRUN_SERVE_HARNESSES` is a new setting: a comma list of harness ids, each trimmed and case-folded. It covers built-in harnesses, harnesses from an owner's module, and recipes alike. Unset, every harness is offered, less the four above on a server that serves others. Set to nothing, or to blanks alone, the server or runner refuses to start and names the setting.
- A harness the server does not offer is refused with 409 `harness_not_allowed`, before anything is queued. This covers an agent's create and definition save, a template's apply and its `dry_run` plan, making a revision current, an inline run, a run start, a held run's start, a message to a run, and a trigger's firing. The message names the harness and never the list.
- Each runner checks its own `AGENTRUN_SERVE_HARNESSES` again when it claims a run. A run queued before the list was set, or under a server whose list differs, fails with `harness_not_allowed` and is not retried. No process is spawned and no scratch folder is laid for it.
- What is stored stays readable: an agent or revision on a harness that is not offered can still be listed, read and deleted. `GET /v2/capabilities` lists only the harnesses that are offered.
- A server serves others when any of these holds:
  - the API-only profile is on;
  - a public URL is set;
  - its listen name resolves past loopback, or the address its listener is actually bound to is not loopback;
  - it has more than one API token, any console API key, or a Postgres store;
  - it runs with `AGENTRUN_SUPERVISOR_ROLE=runner`;
  - its runner runs in its own process.
- The server's own loopback checks use the same resolution. Open setup without a code, and secret writes from the console's session with accounts off, now hold only when the listen name resolves to loopback alone. Before, the name `localhost` or any name starting with `127.` passed without being resolved. A server listening on a name that resolves past loopback now asks for the setup code.
- Who breaks: an opencode, goose, cursor or agy agent on such a server stops running. To keep it, set `AGENTRUN_SERVE_HARNESSES` on the server and on every runner to a list that names its harness, or move the agent to another harness. an opencode, goose, cursor or agy agent on such a server stops running. To keep it, set `AGENTRUN_SERVE_HARNESSES` on the server and on every runner to a list that names its harness, or move the agent to another harness.
