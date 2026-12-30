---
packages: @parcha/agentrun-serve
kind: fix
---
An Ollama that answers with no models is asked again after a few seconds, not 30, so it gets into the model picker sooner once it has a model.
