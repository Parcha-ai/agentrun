---
packages: @parcha/agentrun-serve
kind: fix
---
Pi compaction summary requests now append an `Additional focus:` note explaining that `[... N more characters truncated]` shortens long tool results only in the summary copy and that the assistant read each tool result in full. Before, Pi's compaction prompt shortened tool results to 2,000 characters without stating that the assistant saw the full output, which could lead summaries to describe tool results as truncated or values reported from them as unverified. The note is added on the session's `Models.completeSimple` wrapper so it applies to root sessions and tier models alike, preserves any existing `Additional focus:`, and leaves non-summary requests, compaction timing, retention, and the 2,000-character summary copy limit unchanged.
