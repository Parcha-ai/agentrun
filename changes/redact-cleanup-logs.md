---
packages: @parcha/agentrun-serve
kind: fix
---
Run-end cleanup and the computer janitor redact provider credentials before logging a failure. This closes a suspected path for a provider's error text to expose a credential in the operator log.
