---
packages: @parcha/agentrun-serve
kind: fix
---
Gemini 4 Neon, Carbon and Hydrogen on OpenRouter (`openrouter/google/gemini-4-neon`, `-carbon`, `-hydrogen`) now have a price. Without a model gateway, agy runs on OpenRouter with `gemini-4-neon` as its default. pi-ai's catalog does not list these three models there, so an agy run's first answer was booked at an unknown cost, and the run's spend cap then refused every later request with "what the run has spent is unknown". Each model is now priced at Google's list price, which OpenRouter bills, with Google's 1M-token context and 64K-token output, on Gemini 4 Argon's OpenRouter wire.
