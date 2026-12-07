---
packages: @parcha/agentrun-serve
kind: feature
---
The console's node form offers a decision node's `model` among the models its provider lists in `GET /v2/capabilities` (Jev's when the node names no provider). Jev and OpenRouter lists are suggestions, so "Another model…" types one off the list, and a model the node already names off the list opens there with its text. Parallel's list is the only models it takes, so it offers no typed model. A provider that lists no models keeps the plain text field.
