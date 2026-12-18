---
packages: @parcha/agentrun
kind: fix
---
`agentrun template install --dry-run` on a terminal now ends with an install that works when the server answers with a package it ships (a hosted tier answers a marketplace source with its bundled copy): the hint repeats the source as given, where it said `agentrun template install <name>@null`.
