---
packages: @parcha/agentrun-serve
kind: fix
---
A stop of a message that waits for its turn, sent from a joined terminal, is kept on that message before the terminal hears that it is done. A runner that takes the run over in between stops the message too, and the model is never asked for it. Where the stop can't be kept, the terminal is told that nothing was stopped. The next message always carries the stopped words, also when it comes right behind the stop.
