---
packages: @parcha/agentrun-serve
kind: fix
---
`POST /templates/{id}/apply` with `dry_run: true` now makes the checks the apply's save makes, and refuses with the apply's own `422 input_invalid`, word for word, where the save would refuse. Before, the plan checked only for a missing place, so a package granting a catalog tool its harness can't offer (a Monid endpoint whose input Codex refuses, for example) planned as a clean create while the apply was refused. The plan lists the MCP servers it grants tools of and pins its Monid grants as the save does (reads that charge nothing), so an MCP server that can't be listed refuses the plan as it refuses the apply. With no Monid key here the plan still lists `MONID_API_KEY` under `missing_secrets`, as before.
