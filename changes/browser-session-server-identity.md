---
packages: @parcha/agentrun-serve
kind: fix
---
Run browser sessions record which server created them. A claim's browser lookup and cleanup skip sessions marked for another server when stores share a provider. Existing unmarked sessions keep their previous handling.
