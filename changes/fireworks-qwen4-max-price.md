---
packages: @parcha/agentrun-serve
kind: fix
---
A gateway run on `fireworks/qwen4-max` is now priced at Fireworks' price: $1.50 input, $0.075 cached input and $4.50 output a million tokens, with a cache write billed as input. pi-ai lists Fireworks' entry only as `accounts/fireworks/models/qwen4-max`, so the gateway id was priced at another provider's bare `qwen4-max`, with a $1.875 cache write. That provider's price counted the uncached prompt, which the gateway reports as cache writes, at 25% over what Fireworks bills. Run figures and spend-cap holds on the model now match the gateway's bill. Other Fireworks ids are priced as before.
