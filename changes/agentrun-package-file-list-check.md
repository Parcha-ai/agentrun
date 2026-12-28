---
packages: repo
kind: ci
---
Extract `allowedExtraFiles` into `scripts/package-allowlist.mjs` and add a fast unit test (`scripts/package-allowlist.test.mjs`) that checks `packages/agentrun/lib/` and `packages/agentrun/bin/` against `allowedExtraFiles.agentrun` on pull requests.
