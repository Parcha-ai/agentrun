---
packages: @parcha/agentrun-serve
kind: feature
---
An agent can hold its fal tool to its listed models on the model gateway too: `definition.tool_settings.fal.only_listed: true` (an agent's own, on `fal` only; `true` or left out). With it, a model the agent does not list is refused unsent in the words a server's own fal key uses (`<model> is not one of this agent's fal models: <its models>. Nothing was sent.`), fal's catalog is never asked, nothing is booked, and the tool's description says it makes jobs on only those models. A save keeps it beside the models. A package names it as `tool_policy.fal.only_listed: true`, which apply writes beside the models, and an export writes it back; an agent held to no models is not exported (blocked, `tool_policy`), as its package would make jobs on any priceable model. Left out, the gateway also makes jobs on any model fal's catalog has that the server can price, as before.
