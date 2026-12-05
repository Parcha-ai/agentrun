---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: fix
---
The served document's `Capabilities` declares the fields a hosted backend's answer carries, `hosted`, `deployments` and `sign_in` (its device sign-in offer, which `agentrun login --to cloud` reads), so that answer meets the schema and the generated clients type it. A local server sends none of them. The contract's hosted bearer text no longer names a key prefix: it depends on the deployment.
