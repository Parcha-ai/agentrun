---
packages: @parcha/agentrun-serve
kind: feature
---
A backend using a workspace token can read its assigned board's provider id and connection status with `GET /v2/embedded-device`. The API-only server returns `404` unless the workspace has a valid grant and a current embedded pairing.
