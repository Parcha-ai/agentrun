---
packages: @parcha/agentrun-serve
kind: fix
---
Gemini 4 Neon, Carbon and Hydrogen (`gemini-4-neon`, `gemini-4-carbon`, `gemini-4-hydrogen`) now have Google's list price in serve's catalog, on Google's providers and through a model gateway. Before, pi-ai's catalog listed only Gemini 4 Argon, so a run on any of the three had no price: a run with a spend cap was refused with "has no price here, so a run's spend cap cannot be kept on it", and the cost of a run without one read as unknown. Prices are USD per million tokens, Standard paid tier: Neon $3 input, $15 output, $0.15 cache reads; Carbon $4, $20, $0.20; Hydrogen $1.50, $7.50, $0.075. Each model has a 1M-token context and 64K tokens of output.
