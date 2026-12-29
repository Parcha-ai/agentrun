---
packages: @parcha/agentrun
kind: fix
---
Waiting for a message ends when the message was refused. `runs message --wait` and `runs wait --message` went on to `--timeout`, or for good, when the run listed the message in `refused_messages`. They now end with the reason on stderr, print no answer, and exit 6.

They also end, exit 1, when the run failed or was cancelled after the message was sent. An end that may be older than the message still does not count, since the message can open the run again: the wait says so once and goes on.

`runs wait` alone still prints the run's answer. When the run refused a message after that answer, it says so on stderr with the reason and exits 6 where it exited 0.
