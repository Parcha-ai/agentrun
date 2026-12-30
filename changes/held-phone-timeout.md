---
packages: @parcha/agentrun-serve
kind: fix
---
A hosted phone now gets a provider timeout one minute beyond its held start's lifetime limit, up to the provider maximum. Retries use the same limit, including when the server supplied it.
