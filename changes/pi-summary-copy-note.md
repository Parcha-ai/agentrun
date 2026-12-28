---
packages: @parcha/agentrun-serve
kind: fix
---
Pi compaction summary requests now append an `Additional focus:` note explaining that `[... N more characters truncated]` shortens long tool results only in the summary copy and that the assistant read on past every such note. Before, Pi's compaction prompt shortened tool results to 2,000 characters without stating that only the summary copy was cut, which could lead summaries to describe tool results as truncated or values reported from them as unverified or not seen. The note keeps what the assistant reported—both the values it reported and any place where it said a result was cut or incomplete—and is added on the session's `Models.completeSimple` wrapper so it applies to root sessions and tier models alike, preserves any existing `Additional focus:`, and leaves non-summary requests, compaction timing, retention, and the 2,000-character summary copy limit unchanged.
