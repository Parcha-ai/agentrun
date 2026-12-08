---
packages: @parcha/agentrun-serve
kind: fix
---
On a server that runs fal on its own `FAL_KEY`, a Kling v3 text-to-video job (pro or standard) or a standard image-to-video job is priced from its `duration`, the field fal's OpenAPI names as the video's length in seconds. Before, serve refused these jobs as unpriceable, because it knew no input that sets their length. A Kling v3 job that splits its video into shots (`multi_prompt`, each shot with its own duration) is now refused as unpriceable on all four endpoints, pro image-to-video included, which used to price it at `duration`. fal's OpenAPI does not say whether such a video is billed at its `duration` or at the sum of its shots. Send the job without `multi_prompt` to have it priced. Gateway servers are unchanged: they hold the operator's price for each job.
