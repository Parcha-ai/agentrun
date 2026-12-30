---
packages: @parcha/agentrun-serve
kind: fix
---
The console's page of a run started with `on_model_key_spent: "wait"` shows a sentence in place of its message box once the run's turn has ended: a message then needs a new `model_key`, so send it through the API. A stopped run says that it goes on once a message brings a new model key.
