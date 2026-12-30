---
packages: @parcha/agentrun-computer
kind: feature
---
The daemon's source now holds the computer protocol's `ui` group in Go: its engine, and a source that reads and acts on a window through Cua Driver (0.87.0) over MCP on a reader and writer it is given. Nothing calls either yet, so no computer serves `ui.observe` or `ui.act` differently than before. The source counts every field that takes text and does not say it is no password as a password, a Document excepted: its value is never read, and a set of it is never verified. The driver says a field is no password only for an Edit control; for every other type it sends `is_password` only when it is true. So the values of its combo boxes, custom fields and grid cells (a spreadsheet's among them) are not read.
