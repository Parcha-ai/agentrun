---
packages: @parcha/agentrun-serve, @parcha/agentrun-client, @parcha/agentrun
kind: feature
---
A host names the sandbox provider a template's agent gets: `default_sandbox` on POST /v2/templates/{template}/apply, its dry run too, from a server token.
It counts where the package asks for a shell or a sandbox, since a package names no provider itself, and takes the place of the server's own pick. The plan shows it as `computer.provider`, and the apply writes it as the agent's `definition.computer`, which each run reads. An agent applied before moves to it when it is applied again with `agent_id`, and the plan and the apply say from what in `warnings`. A package with no `computer` list leaves a computer that an edit of the agent set. A provider this server doesn't offer, or that isn't ready, is 409 `agent_not_runnable` with a field `default_sandbox` saying why, for the plan and the apply alike, and nothing is written. Any credential but a server token is 403 `forbidden` with `details.reason: "server_token_only"`. Without the field the server picks as before. `features.default_sandbox` (GET /v2/capabilities) says that the server takes it.
