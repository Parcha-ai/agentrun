---
packages: @parcha/agentrun-serve
kind: feature
---
A box's default network list adds 1Password, so its CLI (`op`) works in a sandbox: `cache.agilebits.com`, where the box image's `op` is downloaded from on first use, and `*.1password.com`, `*.1password.eu` and `*.1password.ca`, where it reads secrets. It still needs a token the run was given. A server that sets `AGENTRUN_BOX_ALLOW` keeps its own list; add these to it for `op`. A run launched before the update keeps the list it was launched with.
