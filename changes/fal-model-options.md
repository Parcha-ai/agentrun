---
packages: @parcha/agentrun-serve, @parcha/agentrun-client, @parcha/agentrun
kind: feature
---
`GET /v2/settings/fal/models` lists the fal models an agent can pick for its `fal` tool: a short featured order (FLUX, Nano Banana 2, Veo 3.1 Fast, Kling v3, Stable Audio 2.5, ElevenLabs Music and TTS), then fal's own catalog of image, video and audio models, searched with `q`, narrowed by `category`, and paged by `cursor`. The catalog is public and is read with no key. Each answer is kept ten minutes, and fal's rate limit is a 424 with its wait, never an empty list. A pick is an id: the price of one job of each model is still the one written in `tool_settings.fal.models`. The clients and the CLI gain `list-fal-models`.
