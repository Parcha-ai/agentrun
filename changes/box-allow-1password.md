---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: feature
---
A box's default network list adds 1Password, so its CLI (`op`) works in a sandbox: `cache.agilebits.com`, where the box image's `op` is downloaded from on first use, and `*.1password.com`, `*.1password.eu` and `*.1password.ca`, where it reads secrets. It still needs a token the run was given. A server that sets `AGENTRUN_BOX_ALLOW` keeps its own list; add these to it for `op`. A run launched before the update keeps the list it was launched with. On Modal, whose tags hold 512 bytes, the longer list is stored more tightly where a long image name needs the room; a server from before this update does not recognise a sandbox stored that way.
