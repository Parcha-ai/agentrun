---
packages: @parcha/agentrun
kind: fix
---
`agentrun runs message` sends a message again by itself when the server refuses it for now (`retryable: true`, as in the seconds after a run's turn ends, or 409 `idempotency_in_progress`) or the connection closes before the answer. It waits as long as the refusal asks, backing off as `runs start --wait` does, for at most 120 seconds in all (and never past `--timeout` with `--wait`), with a line on stderr per wait; then it prints the last refusal and exits as before. Every try carries the same body and the same `Idempotency-Key`, yours or one made for the command, so the run gets the message once. A refusal that is not retryable, or that asks for a longer wait than is left, still ends the command at once. When a try had no answer from the server, the last lines say that the run may have the message already, and name the key to send it again with.
