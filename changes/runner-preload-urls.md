---
packages: @parcha/agentrun-serve
kind: fix
---
Runs now start from installation paths containing literal percent sequences such as `%41`. Both bundled and unbundled runners pass file URLs for the modules Node loads before the run starts.
