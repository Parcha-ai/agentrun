---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
A run that failed with `details.reason` `model_error` or `harness_error` now also says, as data, which model it ran on and what HTTP status its model request failed with (the provider's, or a gateway's in front of it): `details.model` (`provider/model`, as the run's start pinned it) and `details.status` (400 to 599). A caller that withholds the provider's words, which can quote the request, can still say "the model request for faux/faux-1 failed with HTTP 404". The status is read only from where each harness puts it at the start of its error (pi-ai's `404: …` and `… API error (404): …`, the Claude CLI's `API Error: 404`, Codex's `unexpected status 404`), the same place a refused key's 401 is read from, and never from the provider's words. Either field is left out when the run has none. The error's words and every other reason are unchanged.
