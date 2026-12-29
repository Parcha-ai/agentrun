---
packages: @parcha/agentrun-serve
kind: fix
---
`computers_list` and `GET /computers/held` now name the image each computer started from, as the start's answer and `GET /computers/held/{id}` already do: a provider default or a size's pinned snapshot included, null when it is unknown.
