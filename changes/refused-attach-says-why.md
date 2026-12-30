---
packages: @parcha/agentrun-serve
kind: fix
---
A terminal that dials a run paused idle or paused at its cap is told why. The refusal is a 404 with the words in its error body: "Paused after 10 minutes with nothing to do. A message wakes it." or "The run is paused at its cap." `agentrun claude` shows them. A run that waits on a question, has ended or doesn't exist is refused without words.
