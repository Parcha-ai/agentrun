---
packages: @parcha/agentrun-serve
kind: feature
---
`GET /v2/runs/{id}` says `computer_silent`, with the time its computer last answered, while a working run's computer has given no sign of life for a minute and is being tried again. `capabilities.features.computer_silent` says that the server tells it.
