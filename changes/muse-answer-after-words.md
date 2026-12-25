---
packages: @parcha/agentrun
kind: fix
---
`agentrun muse`: an answer is drawn when the model also said something earlier in the same turn, for example before a command. Muse Code draws one final answer a turn, and each text was sent to it as one, so only the first showed. The run and its record always had the whole answer.
