---
packages: @parcha/agentrun-serve
kind: fix
---
A run's trace (`GET /v2/runs/{id}/trace`) now lists the model requests the server sent beside the harness's own. Before, it left them out, though they were booked and billed as the run's spend. Two kinds were missing:
- A replay's or an audit shadow's grader request, made at the run's end to compare its answer with the other one, was missing. It is now a `model` span labelled `grader` (`agent_label`), with its model, tokens, cost and status.
- A learned workflow's model node requests were missing. A run the workflow served read `model_requests: "not_recorded"`, and its only span was the `learned_workflow` call. Each node request is now a `model` span under that call. It is labelled by its node, with the `tier` the node named (a new optional field), when the call's record says which node the request was. Otherwise it is labelled `learned_workflow`. Such a run now reads `priced`.

Nothing about what a run is charged changes. The spans read the same booking records the run's cost already counts.
