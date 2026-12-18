---
packages: @parcha/agentrun-serve
kind: feature
---
The fal tool searches fal's catalog: `{ search, category?, cursor? }` lists the image, video and audio models this server can price (the same listing as `GET /v2/settings/fal/models`), with `next_cursor` for the next page; it makes no job and charges nothing. Its description tells the model to search before saying a model isn't available, and that a model found makes a job only once the agent's fal models name it. A call that names neither a model nor a search is refused in words.
