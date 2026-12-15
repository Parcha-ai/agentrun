---
packages: @parcha/agentrun-serve
kind: fix
---
Listing and downloading run files skips rebuilding the run's timeline and spend for each request. File visibility and redaction are still checked on every read.
