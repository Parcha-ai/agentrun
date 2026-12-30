---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: feature
---
A run's second computer starts from the dev box image: compilers, Go, pnpm, bun, uv, tmux, PostgreSQL and Valkey come with it, so a repository's build and tests run there without installing them. Where the provider can't get the image, the computer starts from the plain box image and the answer says so; where it can't get that one either, no computer is made or billed.
