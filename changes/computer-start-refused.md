---
packages: @parcha/agentrun-serve
kind: fix
---
A run whose computer's provider would not start it, for a reason other than capacity or an unreachable provider (a key the provider refused, a setting it rejects, a workspace to pick), now fails with the error `computer_unavailable` and `details.reason` `start_refused`, not retryable. Before, it failed `run_failed`, the same code as the run's own failures, so a client could not tell "no computer could be had" from "the agent failed" without parsing the words. The message is unchanged: serve's own words, or serve's sentence for the provider's class of failure, opening "<provider> could not start a <kind> computer: ". The provider's own words stay in the server's log with the run's id, as for capacity and unreached. The run's Timeline now says why in those words too, as it already does for capacity and unreached.
- The claim's error for such a start now begins with its code (`computer_unavailable: <provider> could not start a …`), as capacity's and unreached's already do. A client that matched the old message from its first word should match from after the code, or read `details.reason`.
- `RunError.details.reason` gains `start_refused`. The generated TypeScript, Python and console clients are regenerated.
