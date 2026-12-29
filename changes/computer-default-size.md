---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: fix
---
When you omit the size, `computers_providers` and `computers_start` report a metered provider's declared default where known. The start leaves CPU and memory settings to the provider.
