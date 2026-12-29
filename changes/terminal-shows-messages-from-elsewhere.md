---
packages: @parcha/agentrun
kind: fix
---
`agentrun claude`: when a run ended while its terminal had no connection to it, the terminal now shows what was said in the run meanwhile, the messages sent to it from elsewhere and their answers, in order, and each later end of the run. Before, only the last answer was drawn.
