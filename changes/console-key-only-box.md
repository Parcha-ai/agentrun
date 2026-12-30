---
packages: @parcha/agentrun-serve
kind: fix
---
The console's page of a run started with `on_model_key_spent: "wait"` no longer offers a message box between the run's turns or once it has completed: the server refused what was typed there, for the box sends no model key. A sentence there says to send the message through the API with `model_key`, and a stopped run says it goes on once a message brings a new model key.
