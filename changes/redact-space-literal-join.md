---
packages: @parcha/agentrun-serve
kind: fix
---
Redacting text in pieces now uses a view-invisible control at piece and long-run boundaries, so a boundary cannot close a Python or JSON string literal and expose the rest of a held value beside a spaces-only literal.
