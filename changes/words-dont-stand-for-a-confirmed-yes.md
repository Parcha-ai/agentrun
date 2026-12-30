---
packages: @parcha/agentrun-serve
kind: feature
---
Experimental, off by default: with `confirm` in `AGENTRUN_DEVICE_ANSWERS`, an answer in words to a question that wants `confirm` reaches the agent with a line from the server under it: it was not confirmed, whatever it says, and the step waits for a confirmed yes. The line comes from what the answer carries, never from its words, and also follows a plain message that answers such a question. The person's own row in the timeline and what learning keeps are their words alone.
