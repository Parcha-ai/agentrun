---
packages: @parcha/agentrun-serve
kind: fix
---
A model gateway's `deepseek-v4.1-flash-1214`, which names no provider, is held at the highest list price among the providers a gateway may serve it from (Baseten's: $0.25 input, $0.005 cached input, $1 output a million tokens), so a run's spend cap covers whichever one answers. It was held at Fireworks' lower price. `fireworks/deepseek-v4.1-flash-1214` keeps Fireworks' price.
