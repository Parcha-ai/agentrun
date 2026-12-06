---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: breaking
---
A provider descriptor's configurations each declare `isolation` (`host`, `container`, `gvisor`, `microvm`, `vm` or `machine`, as its provider's `capabilities()` declares it when built with the configuration's options): `defineProvider` refuses one that does not, in words. A descriptor of your own adds it to each entry of `capabilities` (and `parked`).
The router reads it: `routeComputer` takes `image` (one the provider offers for the kind by name) and `isolation` (the least it takes, ranked `container < gvisor < microvm = vm < machine` by `ISOLATION_RANK`) beside `gpu`, and skips each provider whose configuration can't give them, saying why. `offerRefusal` answers that check for one provider.
The MCP computer tools take the same needs: `computers_providers` and `computers_start` take `gpu` ({type, count}), `image` and `isolation`, and each pick shows its isolation, GPU types and most, and images; a named provider that can't give them is refused in words, and the start's answer says the `image` and `gpu` the computer got. `computers_start`'s `idempotency_key` makes a retry answer the computer the first call got and start none. `GET /v2/runs/{run_id}`'s `computer` carries the agent's `image` and a sandbox's `gpu` where its setting names them.
