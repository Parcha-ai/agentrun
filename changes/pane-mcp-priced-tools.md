---
packages: @parcha/agentrun-serve
kind: fix
---
EXPERIMENTAL (a Codex or pi pane): a call of the agent's own MCP tool that carries a price, a price of 0 included, is booked on the run's ledger under its call, as the pane's web calls are and as a headless run's MCP calls are. Before, every priced tool was refused unsent in a pane with "this call has no run to book its price under", so a server saved with a $0 price on each tool could not be used at all. A $0 tool now runs and books $0. A priced tool is held at its price on the run's cap before it leaves, refused in the cap's words when the cap has no room, and settled at its price once it left, so it shows in the run's `tools_usd`. An unpriced tool runs as before. The run's end stops a call still under way and settles it before the run's cost is read.
