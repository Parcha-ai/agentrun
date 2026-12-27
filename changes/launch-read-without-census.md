---
packages: @parcha/agentrun-serve
kind: fix
---
Reading a run's launch no longer loads its census of files, which can be 512 KiB. Every launch read carried it, though most need only the launch's body or its sealed part, and a poll of the timeline read the launch twice. The plain read now leaves the census out in the SQL, on SQLite and on Postgres. The cut of a run asks for the census's digest, which the database makes, and only a cut file read, a run's end and a recount read its text. No answer changes.
