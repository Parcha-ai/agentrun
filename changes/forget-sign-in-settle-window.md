---
packages: @parcha/agentrun-serve
kind: fix
---
Forgetting a saved browser sign-in waits out the browser vendor's settle window: `DELETE /v2/agents/{id}/sign-ins/{key}` answers `409 sign_in_held`, with `details.handed_to`, while a run that was handed the sign-in is running and for 10 seconds after such a run ends or parks on Browserbase (none on Kernel). Try again a few seconds later. Deleting an agent within that window answers `503` and is finished by sending the DELETE again.
