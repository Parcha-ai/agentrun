---
packages: @parcha/agentrun-serve
kind: fix
---
Only the bundled `document-review-batch` template pins both Jev decisions to `jev-1.14.0`. The `certificate-check` template follows the TypeSafe default, `jev-1.16.0`, for inspection and the second look.
