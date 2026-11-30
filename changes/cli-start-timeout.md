---
packages: @parcha/agentrun
kind: fix
---
`agentrun runs start --wait --timeout N` no longer gives up on a start it has already sent. A server can make the run before it answers the start (hosted `/v2` does), so a start answered after N seconds used to leave a running, billing run that the CLI never named. Now, when N is under 45, the CLI waits for that answer until 45 s after the command began (a longer N keeps its whole length), prints the run, and ends the wait as any wait past `--timeout` ends: exit 1 and `wait again with agentrun runs wait <id>`.
- No start is sent again once `--timeout` has passed: a retryable refusal that arrives after it ends the command, exit 1, naming the Idempotency-Key.
- A server that never answers the start is now given up on at the later of N and 45 s, not at N, with the same exit 1 and words that name the bound.
- A started run whose later reads fail (a refusal, or no server reached) is named on stderr, with how to wait for it again, whatever `--timeout` is.
