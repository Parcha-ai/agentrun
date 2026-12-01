---
packages: @parcha/agentrun-kernel, @parcha/agentrun-serve
kind: feature
---
A run's model requests now name whose money they drew. Behind a model gateway, the deployment the gateway's response says served a request (LiteLLM's `x-litellm-model-api-base`) decides it: `*.openai.azure.com` and `*.services.ai.azure.com` are `azure`, `api.openai.com` is `openai`, `api.anthropic.com` is `anthropic`. The `tokens` lines of `GET /runs/{id}/usage` carry it as `charged_by`, a line per charger, so the same model served by Azure and by OpenAI is two lines. A response that names no deployment is charged to the model's primary provider (an `agent-model/<vendor>/<id>` id's vendor, else the vendor its id is named by) and its line says so with `charged_by_fallback: true`. A model on a provider's own key is that provider's; a ChatGPT plan's, a Claude login's, a local or faux model names none. A run's allowance may now name `azure`.
The model proxy keeps the served deployment's host on a request's usage and its `runner.turn` record as `servedHost` (`servedHostOf` in `@parcha/agentrun-kernel/host`): the host alone, never its path, and none for a value with credentials in it.
