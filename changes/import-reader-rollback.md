---
packages: @parcha/agentrun-import
kind: fix
---
A custom session reader that throws before returning its promise now reports the file as unreadable and rolls back its record ownership. A readable copy can still supply the requests.
