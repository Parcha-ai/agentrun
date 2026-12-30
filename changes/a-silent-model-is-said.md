---
packages: @parcha/agentrun-harness-claude, @parcha/agentrun-serve
kind: fix
---
A Claude Code run says when its model gives no answer: after a few seconds of retries, a joined terminal and the run's
timeline read that the agent is asking again. An answer that broke off before its end is followed by a line that says so,
and a failed run's error no longer advises checking a gateway at the runner's own local address.
