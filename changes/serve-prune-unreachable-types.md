---
packages: @parcha/agentrun-serve
kind: fix
---
The package no longer ships the 411 declaration files that none of its `exports` reach. Its tarball drops from 1716 to 1305 files, so an install has less to unpack. Every type a consumer can import is still there. The build now fails if a reachable declaration imports a file that has none.
