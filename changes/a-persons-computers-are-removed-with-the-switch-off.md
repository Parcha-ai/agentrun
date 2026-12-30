---
packages: @parcha/agentrun-serve
kind: fix
---
`DELETE /v2/owned-computers` removes a person's own computers with `AGENTRUN_OWNED_COMPUTERS` on or off, and clears what each computer said of itself, its name included.
