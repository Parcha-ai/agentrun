---
packages: @parcha/agentrun
kind: fix
---
`agentrun runs message --wait`, sent again under the same `--idempotency-key` after the message's turn was over, ends at once with the run and its exit code instead of waiting out `--timeout`. It goes by the run's `after_message_id` where no timeline row names the message; a failed or cancelled run ends the wait on any server. A message the run refused exits non-zero, and an answer that may be another message's is said to be so on stderr. Where the server does not say whether the turn is over, the wait goes on, as the turn may not have started, and stderr says why.
