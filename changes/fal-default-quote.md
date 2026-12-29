---
packages: @parcha/agentrun-serve
kind: fix
---
For a model priced per megapixel, a fal quote can now use the model's declared default image size when the request omits it. An explicit size still takes precedence. If the model declares no usable default, the existing fallback still applies.
