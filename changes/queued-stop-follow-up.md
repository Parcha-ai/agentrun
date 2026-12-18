---
packages: @parcha/agentrun-serve
kind: fix
---
After a run stops while queued, a refused trigger follow-up leaves it stopped without sending a request to the model. An owner follow-up sends the original input and the new message in one first turn. Both paths also handle stops written by older releases.
