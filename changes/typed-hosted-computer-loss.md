---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: breaking
---
Hosted computer calls now return `gone` with `goneReason: "provider_deleted"` in place of `not_found` when the provider confirms deletion. Use the reason to distinguish confirmed deletion from a dropped connection. Serve also returns `gone` when the sandbox replacement limit is reached.
