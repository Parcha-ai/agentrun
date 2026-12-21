---
packages: @parcha/agentrun-serve
kind: feature
---
Gemini Helium (`gemini-helium`), Google's successor to Gemini 4 Hydrogen, is in serve's catalog at Google's price, on Google's providers, on OpenRouter (`google/gemini-helium`) and through a model gateway. It is priced but not offered in the Model picker yet (its catalog rows are marked unreleased). pi-ai's catalog does not list it yet, so before this a run on it had no price: a run with a spend cap was refused with "has no price here, so a run's spend cap cannot be kept on it", and the cost of a run without one read as unknown.

Prices are USD per million tokens (input, output, cache reads), Standard tier, the same as Gemini 4 Hydrogen's: on `google` and OpenRouter, Google's list price, $1.50, $7.50, $0.075; on `google-vertex`, Vertex AI's non-global price, 10% higher, $1.65, $8.25, $0.0825. A model gateway's id names no provider, so it takes the higher, Vertex price. It has a 1M-token context and 64K tokens of output, and takes Gemini 4 Hydrogen's wire and thinking levels. The `agy` harness does not run it: the pinned Antigravity CLI does not list it.
