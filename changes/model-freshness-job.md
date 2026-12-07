---
packages: repo
kind: ci
---
A weekly job (`.github/workflows/model-freshness.yml`, `scripts/model-freshness.mjs`) files serve's model list falling behind in one issue. It checks three sources:
- pi-ai's catalog against npm's latest release: the models a newer pi-ai adds and drops, per provider.
- Each model vendor's own list of chat models, where its key is a repository secret.
- The model gateway's models that serve's own price lookup finds no metered price for, where its URL is a secret.

Without those secrets, only pi-ai is checked. npm's latest pi-ai is read in a job of its own with no secrets and no write permission, and only its model ids reach the job that holds the keys. A configured check that fails keeps the issue open with the failure in it. The issue closes only when every configured check succeeds and nothing is behind.
