---
packages: @parcha/agentrun-serve
kind: fix
---
While a kept computer holds a private copy of a run's folder, writes and deletes under that folder through the workspace disk API return a retryable 409 `home_busy`. You can change the file once the run continues or its computer is no longer kept.
