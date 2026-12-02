---
packages: @parcha/agentrun-serve
kind: fix
---
Gemini 4 Neon, Carbon and Hydrogen (`gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`) now have Google's price in serve's catalog, on Google's providers and through a model gateway. Before, pi-ai's catalog listed only Gemini 4 Argon, so a run on any of the three had no price: a run with a spend cap was refused with "has no price here, so a run's spend cap cannot be kept on it", and the cost of a run without one read as unknown. Gemini 4 Argon is now priced at Google's current price too: pi-ai lists it at the promotional $2 input, $10 output that ended on 2026-11-30, half of what Google bills since.

Prices are USD per million tokens (input, output, cache reads), Standard tier. On `google` (and OpenRouter's `google/gemini-4-argon`), Google's list price: Neon $3, $15, $0.15; Argon and Carbon $4, $20, $0.20; Hydrogen $1.50, $7.50, $0.075. On `google-vertex`, Vertex AI's non-global price, 10% higher: Neon $3.30, $16.50, $0.165; Argon and Carbon $4.40, $22, $0.22; Hydrogen $1.65, $8.25, $0.0825. A call to Vertex's `global` endpoint is billed the list price, so a hold on one errs 10% high. A model gateway's id names no provider, so it takes the higher, Vertex price. Each model has a 1M-token context and 64K tokens of output.
