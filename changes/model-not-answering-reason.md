---
packages: @parcha/agentrun-harness-acp, @parcha/agentrun-kernel, @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
A run that ends because its harness's model service did not answer says so in a field: `details.reason` on its error is `model_not_answering`, in place of `harness_error`, and so is `cause` on its `run_ended` line. Muse Code's and Grok Build's runs carry it today.
