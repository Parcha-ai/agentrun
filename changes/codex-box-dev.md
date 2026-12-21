---
packages: @parcha/agentrun
kind: feature
---
A hosted `agentrun codex` agent's box starts from the dev box image (compilers, Go, uv, pnpm, PostgreSQL and Valkey). The CLI names `computer.image: "dev"` when it makes the caller's own agent, and adds that one field to an agent it made before, on the agent's next start, saying so. A server that does not offer the dev image keeps the box's own image, said in one line.
