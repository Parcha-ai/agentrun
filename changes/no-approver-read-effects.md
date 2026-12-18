---
packages: @parcha/agentrun-serve
kind: fix
---
The save warning for tools no one can approve now reads each MCP tool's effect from the save's listing, as the run's gate does. Under a server wildcard with `allow_reads`, a read tool (`readOnlyHint`) gets no warning, since its calls run. A write, a destructive tool, or one the server doesn't annotate is named, since each of its calls asks and is refused.
