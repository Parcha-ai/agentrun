---
packages: @parcha/agentrun-serve, @parcha/agentrun-kernel
kind: feature
---
A run's trace says which tools each model request offered: `tools_offered` on a model span lists their names, whether or not one was called, on the spans where the list changes. A run whose requests pass the model proxy keeps the list on its request records, written again only when it changes. It holds names alone, no description, schema or argument. A tool's name past 200 characters is not noted.
