---
packages: @parcha/agentrun-serve
kind: fix
---
A request to `POST /v2/hooks/{trigger_id}` signed by the secret of a webhook trigger that is turned off now answers `409 trigger_off`, saying the trigger is off and how to turn it on, and fires nothing. Before, it answered the `401` that says the request is not signed by the trigger's secret, so a sender with the right secret looked for a signing bug. A request signed by any other secret, an unknown trigger, and every other refusal still answer the same `401`, so no trigger id or state is learned without the secret.
