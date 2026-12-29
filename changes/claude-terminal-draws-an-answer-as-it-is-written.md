---
packages: @parcha/agentrun, @parcha/agentrun-serve, @parcha/agentrun-harness-claude
kind: feature
---
`agentrun claude` draws an answer line by line while the model writes it, as Claude Code does on your own machine. Before, only the spinner showed until the answer was finished. Esc in the middle of an answer keeps the lines you have read, with "Interrupted" under them. Update both the server and the command line: with one of them older, an answer appears once it is finished, as before. The end of what is written so far is held back until it can be redacted, and it is never drawn if the answer is stopped.
