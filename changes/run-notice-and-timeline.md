---
packages: @parcha/agentrun-serve
kind: fix
---
For a run's end notice, a summary read that can't be served yet is read again so the notice carries the run's title. Plain and `calls=whole` timeline pages now reflect changes to a view they shared.
