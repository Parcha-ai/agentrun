---
packages: @parcha/agentrun-computer
kind: feature
---
The daemon's source now holds the computer protocol's `ui` group in Go: its engine, and a source that reads and acts on a window through Cua Driver (0.87.0) over MCP on a reader and writer it is given. Nothing calls either yet, so no computer serves `ui.observe` or `ui.act` differently than before.
