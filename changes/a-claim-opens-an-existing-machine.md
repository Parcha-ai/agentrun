---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: feature
---
A run's claim can open the machine that somebody else made and that the run's launch names. No start can name one yet. The claim reserves the machine, says it works on it before it sends anything there, and says every 30 seconds when the machine last answered. A connection that breaks is made again at the next call, and the call that was cut is never sent twice. A run that can't have its machine ends with `computer_unavailable`, in words that say why and never name the machine, and can be continued. `openExisting` no longer repeats an id that is not one of the vendor's in its refusal.
