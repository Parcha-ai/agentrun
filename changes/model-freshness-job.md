---
packages: repo
kind: ci
---
A weekly job (`.github/workflows/model-freshness.yml`, `scripts/model-freshness.mjs`) files serve's model list falling behind in one issue. It checks three sources: pi-ai's catalog against npm's latest release (the models a newer pi-ai adds and drops, per provider); each model vendor's own list, where its key is a repository secret; and the model gateway's models that no catalog prices, where its URL is a secret. Without those secrets, only pi-ai is checked.
