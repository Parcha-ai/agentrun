---
packages: @parcha/agentrun-serve
kind: fix
---
A model request a pane's model proxy refused before sending it (its policy's refusal) now reads on the run's timeline as not sent and costing nothing, with no request counted, instead of "its cost is unknown: the provider sent no price and may still bill it". The pane journals the refusal as `agentrun.model_request_unsent`, and the CLI's own error that carries its words becomes that refusal's row. A failure a provider answered keeps its note.
