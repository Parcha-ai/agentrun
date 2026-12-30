---
packages: @parcha/agentrun-computer
kind: feature
---
The daemon's source now holds the computer protocol's `ui` group in Go: its engine, and a source that reads and acts on a window through Cua Driver (0.87.0) over MCP on a reader and writer it is given. Nothing calls either yet, so no computer serves `ui.observe` or `ui.act` differently than before. The source counts every field that takes text and does not say it is no password as a password: its value is never read, and a set of it is never verified. The driver says a field is no password only for an Edit control; for every other type it sends `is_password` only when it is true, so the values of its combo boxes and custom fields are not read. A Document and a grid's cell (DataItem) are the two exceptions, passwords only when the driver says so, or no text could be read in a word processor and no cell in a spreadsheet. An Edit inside a cell is judged as any Edit.
