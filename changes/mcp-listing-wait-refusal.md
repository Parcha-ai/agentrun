---
packages: @parcha/agentrun-serve
kind: fix
---
An MCP listing whose check ran out of time because it first waited for other listings' checks is refused as one to try again, in words that name the wait (424 upstream_failed: "it waited 2.9 s for other listings' checks, and the check of the listing did not finish within 1520 ms, what its listing had left. Try again."). Before, it got the words for a listing too large to check, which say to grant the server's tools by name. A check counts as cut by its wait when the wait left it a tenth or more short of the time it would have had. One that ran out of its own time still names what to grant. The 3 s a check runs at most is counted on the clock, not in CPU time, so which listings it refuses depends on how fast and how busy the host is.
