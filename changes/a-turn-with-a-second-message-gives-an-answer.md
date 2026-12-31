---
packages: @parcha/agentrun-serve
kind: fix
---
A person's message that joins a running turn leaves the turn owing an answer: when the turn then ends with nothing said after that message, the model is asked once to go on. When it says nothing again, the run ends as it is: completed, with the files and the output it made, its wakes standing, and a line on its timeline that the message has no answer. What a command-line agent had said when it took the message stands before the message in the run's record.
