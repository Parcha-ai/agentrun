---
packages: @parcha/agentrun-computer
kind: fix
---
The isolation probe's socket search (the `isolation.vendor-agent` conformance case) now walks each root to any depth, bounded by its 50,000-entry budget alone. It stopped at 8 levels below each root, so on an image with toolchains deeper than that under `/opt` (Freestyle's VM, Groundbox's default image) the case read "folders deeper than 8 levels were not searched" and failed as unproven, though the fence held. The walk follows no link, so it visits each folder once, and the entries it walks are its whole cost. A root past the entry budget is still named as not searched whole.
