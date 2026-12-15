---
packages: @parcha/agentrun-serve
kind: fix
---
A fal price whose unit fal's pricing API states with whitespace around it is read without it. fal states two MiniMax speech endpoints (`fal-ai/minimax/speech-02-turbo`, `fal-ai/minimax/preview/speech-2.5-turbo`) per `"1000 characters "`, so every job on them was refused as a unit serve can't count; they are now priced per 1000 characters of their text, as every other such endpoint is. Both the fal tool's price read (`priceIn`) and `POST /v2/fal/quote` trim the unit.
