---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: fix
---
When a caller omits the size, `computers_providers` and `computers_start` use a metered provider's default size or the smallest size it offers. A named plan or range selected this way is sent to the provider at start.
