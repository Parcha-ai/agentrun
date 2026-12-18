---
packages: @parcha/agentrun-serve
kind: fix
---
The server's start sweep of ended runs with no stored cost finishes on a store with large journals. It asked Postgres about every such run's journal in one statement, which on a big store outlived its 12 s bound, so the sweep failed at every start. It now asks about one run at a time, and parses a journal record only when its text names the record kind it looks for. A server told to stop ends the sweep between two runs.
