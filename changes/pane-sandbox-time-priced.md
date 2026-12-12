---
packages: @parcha/agentrun-serve
kind: fix
---
A pane run's sandbox time is now booked on the run's ledger at its provider's price, as a headless run's computer time is. Before, a pane's claim made its sandbox with no ledger, so its `compute_time` usage lines said `unpriced` with `usd: null` and its interval's `booked_seconds` stayed 0, even on a provider with a list price such as Archil. Each stretch is now held and booked on the run's cap. The run's end books the time since the last stretch before it writes the cost, so the end's `cost.usd` includes the sandbox time. When a capped pane's cap has no room for its sandbox's next stretch, that sandbox is let go in the cap's words, and the pane's next sandbox is refused until a raise makes room.
