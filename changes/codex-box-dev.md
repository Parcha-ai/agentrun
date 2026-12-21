---
packages: @parcha/agentrun, @parcha/agentrun-serve
kind: feature
---
A hosted `agentrun codex` agent's box starts from the dev box image (compilers, Go, uv, pnpm, PostgreSQL and Valkey). The CLI names `computer.image: "dev"` when it makes the caller's own agent, and adds that one field to an agent it made before, on the agent's next start, saying so. A server that does not offer the dev image keeps the box's own image, said in one line. On such a box the Codex session starts the image's PostgreSQL and Valkey once, as a process of their own that leaves them running for the box's life (a model's shell command ends what it starts), and gives every model command `DATABASE_URL`, `REDIS_URL`, `PGHOST`, `PGPORT` and `PGUSER`.
