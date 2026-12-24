---
packages: @parcha/agentrun-serve
kind: fix
---
The bundled `document-review-batch` and `certificate-check` templates name `jev-1.14.0` on each Jev node, so they keep the model they were tuned on while Jev's TypeSafe default is `jev-1.16.0`. The other four Jev templates keep the default. A test reads the model each Jev node of every bundled template sends in the request body, through a fake TypeSafe API, and runs both pinned templates and `kyb-documents` end to end on the server.
