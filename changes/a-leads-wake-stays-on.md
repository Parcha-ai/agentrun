---
packages: @parcha/agentrun-serve
kind: fix
---
A wake a run set for itself, a lead's wake for its workers' news included, stays on however many of its firings fail in a row; each firing still fails after its tries, and the server logs `trigger_wake_failing` at the fifth.
The next time a lead is woken it is also told of the workers' ends that no turn of it heard of, each once. Where the launch hook did not take the message, `wake_missed.reason` says so in words for a person; the firing keeps the hook's failure.
A wake that reads `auto_paused` goes on again with a person's message if it comes again and again, and a lead's also with its next message to a worker or its next started worker. A person's stop rests every wake of the run that reads `auto_paused`; a removal or a turning off holds.
