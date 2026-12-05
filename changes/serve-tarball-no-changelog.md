---
packages: @parcha/agentrun-serve
kind: fix
---
The package no longer ships its 2 MB `CHANGELOG.md`, which nothing reads at run time (the server image already deleted it). Installing `@parcha/agentrun-serve`, or running it through `npx @parcha/agentrun`, downloads and unpacks 2 MB less. The changelog stays in the repository and in each GitHub release's notes.
