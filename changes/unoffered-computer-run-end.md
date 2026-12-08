---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: fix
---
A run whose computer this server can't offer (its provider's machines dial in to the server, and the server can't take their dial: a runner in a process of its own that relays no machine's socket, or no public https address) now fails `computer_unavailable`, not retryable, saying that computer isn't available on this server. Before, it failed `run_failed`, which a hosted reader saw as "its model or agent reported an error".
- The fix names the server's environment (`AGENTRUN_PUBLIC_URL`), so the run says it only on a server that serves its owner alone (`serves-others.ts`). Anywhere else the fix goes to the runner's log with the run's id.
- The computer package marks this refusal with `ComputerError.serverLacks` (`relay` or `public_url`), on code `refused`.
