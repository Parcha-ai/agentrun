---
packages: @parcha/agentrun-serve
kind: ci
---
Turn the ten skipped browser sign-in tests in `packages/serve/test/sign-ins.test.mjs` back on, read against the single store. The test helper hands the runner the same stand-in browser vendor as the server, and the crash fixture nothing uses any more is gone.
