---
packages: @parcha/agentrun, @parcha/agentrun-serve, @parcha/agentrun-client
kind: fix
---
`agentrun deploy` and the server's package check now agree on what a deploy is told and what it leaves behind.
- A package whose agent.md has no `version` is told so ("has no version: add `version: 1.2.3`"), apart from a version that is there and not SemVer 2. A missing `name` or `description` gets its own words too.
- The deploy refuses a package over the limits every target's check holds it to, 256 KiB a file and 1 MiB together outside evals/ (the answer's schema counts wherever it is), in the check's words and before anything is sent. It used to check only the import's 8 MiB, so a 2 MB package was uploaded only to be refused. The numbers come from the server's own package module; the rest of the package is still checked by the target alone.
- A deploy whose plan the target refuses deletes the upload it made there, so no template of it is left behind. An upload that replaced an earlier one of the same name is kept. The delete names the upload's sha256, so another upload of the name stored in the meantime is kept too. A delete the target refuses is said after the refusal, and the exit code is the refusal's.
- `DELETE /v2/templates/{template}` takes an optional `sha`: only the package of that sha256 is removed, and another stored under the id since is 412 `precondition_failed` and stays. Without it the delete is as before. The TypeScript client's `template.delete(id, { sha }, options)` sends it, and `template.delete(id, options)` written before still passes its options.
