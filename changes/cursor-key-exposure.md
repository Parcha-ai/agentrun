---
packages: @parcha/agentrun-harness-acp, @parcha/agentrun-serve
kind: docs
---
Cursor's card and the serve README now say that each Cursor run holds the owner's `CURSOR_API_KEY` itself, so anyone who can start or message a run could have it read. Both recommend a separate key for the server. Cursor stays off on a server that serves others unless `AGENTRUN_SERVE_HARNESSES` names it.
