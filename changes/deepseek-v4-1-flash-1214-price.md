---
packages: @parcha/agentrun-serve
kind: fix
---
A model gateway's `fireworks/deepseek-v4.1-flash-1214` (DeepSeek V4.1 Flash 1214 on Fireworks) has a price, so a run with a spend cap on it is accepted instead of refused with "has no price here, so a run's spend cap cannot be kept on it", and the cost of a run without one is known. Prices are Fireworks' serverless Standard list, USD per million tokens: $0.15 input, $0.003 cached input, $0.60 output; a cache write is billed as input. It is priced but not offered in the Model picker.
