---
packages: @parcha/agentrun-serve
kind: fix
---
A person's message that joins a running turn leaves the turn owing an answer: when the turn then ends with nothing said after that message, the model is asked once to go on, and a second turn with nothing ends the run `failed` with `no_answer`, as for a run nobody else wrote in. What a command-line agent had said when it took the message stands before the message in the run's record.
