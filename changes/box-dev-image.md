---
packages: @parcha/agentrun-computer
kind: feature
---
An Archil sandbox can start from the new dev box image: set `image: "dev"` in the agent's computer setting (`{ kind: "sandbox", provider: "archil", image: "dev" }`). The image is `ghcr.io/parcha-ai/agentrun-box-dev:<dev recipe hash>`, built FROM the box image by the release's new `box-dev` job. It adds gcc, g++ and make, Go 1.27.5, pnpm 12.22.0, bun 1.3.14, uv 0.13.17, Node 22.24.0 at `/opt/node22` (Node 24 stays the default), PostgreSQL 17 with pgvector, and Valkey, which also answers to `redis-server` and `redis-cli`. Tools still run as `agentrun-tool` with no root. `agentrun-dev-services start` starts Postgres and Valkey as that user, listening on 127.0.0.1 only, with their data in `$HOME/.agentrun-dev-services`, and prints `DATABASE_URL` and `REDIS_URL`. Any other image name is refused when the run starts, and the refusal names `dev`. With no image set, the box image stays the default.
