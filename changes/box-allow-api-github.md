---
packages: @parcha/agentrun-serve
kind: feature
---
A box's default network list adds `api.github.com`, so the GitHub CLI (`gh`) works in a sandbox the way `git` over HTTPS already did: `gh` calls GitHub's REST and GraphQL API there for every command. A server that sets `AGENTRUN_BOX_ALLOW` keeps its own list; add `api.github.com` to it for `gh`.
