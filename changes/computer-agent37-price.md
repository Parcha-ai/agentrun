---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: fix
---
`computers_providers` and `computers_start` give Agent37's list price for the size a computer gets, from Agent37's published rates: $0.006466 per hour for the default `cpu-2x4`, up to $0.037699 for `cpu-4x32`. A provider's named sizes may each carry a list price (`usdPerHour`), which the router uses before the provider's single price.
