---
packages: @parcha/agentrun-serve, @parcha/agentrun-client, @parcha/agentrun
kind: feature
---
A computer call may name `sealed_as` (1 to 200 printable ASCII characters, no space) beside `method` and `params`, on `POST /v2/computers/{id}/call` and a run's own computer call route: its params are then stored sealed under the server's seal key, bound to the run, the method and that name, until the computer's runner opens them. A server or runner that cannot seal or open them refuses the call; a call without `sealed_as` is stored as before. `features.sealed_computer_calls` in `GET /v2/capabilities` says a server takes the field.
