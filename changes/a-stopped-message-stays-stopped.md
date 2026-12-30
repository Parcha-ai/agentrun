---
packages: @parcha/agentrun-serve, @parcha/agentrun-harness-claude
kind: fix
---
A stop of a message that waits for its turn, sent from a joined terminal, is kept on that message before the terminal hears that it is done. A runner that takes the run over in between stops the message too, and the model is never asked for it. Where it can't be written there, the terminal is told to stop the message again, and its next Esc is for that message. The next message always carries the stopped words, also when it comes right behind the stop.
