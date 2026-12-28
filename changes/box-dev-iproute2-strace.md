---
packages: @parcha/agentrun-computer
kind: feature
---
The dev box image (`image: "dev"` on an Archil sandbox) now has `ip` (iproute2) and strace. Terminal tests that run a CLI with no network but loopback, or slow its file lookups, are skipped where either is missing, and a computer's tools have no root to install them with.
