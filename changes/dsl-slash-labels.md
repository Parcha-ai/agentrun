---
packages: @parcha/agentrun-dsl, @parcha/agentrun-serve
kind: fix
---
A workflow label may no longer hold a `/`. A run names a child workflow's steps `<child>/<step>`, so a label `a/b` beside a child `a`'s step `b` named two nodes in the run's events, receipts and step records. A save (an agent's create or edit, a package apply, `POST /workflows/validate`, `validateWorkflow` by default) now refuses such a label with `NODE_FIELD_INVALID` on the node that has it, saying to rename it, and the workflow editor refuses to write one. A workflow already stored with one still starts and resumes: the run carries one warning on its timeline that counts those labels without naming them, and `validateWorkflow`'s `{ reservedNames: "warn" }` lists each in `reserved`. A stored workflow whose `/` label does name a node twice is still refused where a run needs each name once, as before.
