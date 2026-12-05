---
packages: @parcha/agentrun-serve
kind: fix
---
A paused workflow run's graph no longer reads a map item as working when nothing of it was asked or called: an item the map framed before the pause landed, and never acted in, reads `pending` until the resume (`GET /v2/runs/{id}/graph`). An item whose decision was answered before the pause still reads working (the console draws it held). On the console's run page, the header's status now agrees with the graph: it reads Paused as soon as a pause is answered, while the calls in flight finish, and Working as soon as a resume is answered, where before it kept the old word for a few seconds.
