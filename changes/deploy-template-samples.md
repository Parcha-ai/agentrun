---
packages: @parcha/agentrun
kind: feature
---
`agentrun deploy DIR` sends a package's `samples/` files with it, counted apart from the agent's files as the target counts them (the import's 8 MiB for the whole upload still holds), so a package that names samples deploys whole.
