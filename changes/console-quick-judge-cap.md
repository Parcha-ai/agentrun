---
packages: @parcha/agentrun-serve
kind: fix
---
The console's quick race judge, which starts on its own when every lane has ended, now runs under a spend cap of $0.25 (`max_cost_usd`), as the deep judge runs under its $3. A race's answers cost Jev a fraction of a cent to judge; a quick judge that reaches its cap shows as paused on the race page, with its cap, what its next decision needs and a link to its run to raise it, and the page reads it again when you come back to it.
