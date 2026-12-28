---
packages: @parcha/agentrun-serve
kind: feature
---
`GET /runs/{run_id}/changes` says what a run changed in files: for each file, each call's lines added and removed and a patch. A client that shows changes needs no timeline with each call whole.
