---
packages: @parcha/agentrun-serve
kind: fix
---
A paused run whose raise, approval or message was taken goes on by itself when a store write fails right after: the run is handed back to be resumed from its journal. A write that keeps failing ends the run failed, saying why.
