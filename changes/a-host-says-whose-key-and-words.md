---
packages: @parcha/agentrun-serve
kind: feature
---
A run's start and a message take `goal` from the server's host: `host_key`, the `model_key` is one the host made, and
`by_host`, the words are the host's own and no person's. `POST /runs/{run_id}/stop?by_host=true` is a stop of the host's own.
`capabilities.features.run_goes_on` says that a server takes them.
