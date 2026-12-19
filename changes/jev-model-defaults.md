---
packages: repo
kind: fix
---
Jev now defaults to `typesafe/jev-1.16` on OpenRouter. The bundled `certificate-check` and `document-review-batch` workflows pin both passes to `jev-1.16.0`, matching the TypeSafe default. Explicit 1.14 selections remain supported.
