---
packages: @parcha/agentrun-serve
kind: fix
---
Allow fal jobs to run when a price or an input measurement is unavailable. Capped fal MCP batches still reserve the priced jobs and record unknown charges as unknown. The built-in fal tool and media programs can send jobs with estimates off. Without a quote or a gateway charge, the run books $0. On a server using its own key, fal bills the server separately.
