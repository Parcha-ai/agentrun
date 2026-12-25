---
packages: @parcha/agentrun-serve
kind: fix
---
Raised `maxBuffer` on both `ps` process-list reads in `packages/serve/test/repo-warm-copy.test.mjs` so the warm-copy tests do not fail with `ENOBUFS` on machines whose `ps -eo` output exceeds Node's 1 MiB default.
