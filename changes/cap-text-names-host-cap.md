---
packages: @parcha/agentrun-serve
kind: fix
---
On a run with `limits.rates`, the wrap-up's sentence for a cap below what the model needs for one more step and an answer now names both figures. It gives the cap as its host set it and the share that cap leaves the model at its provider's rate, with the need in the model's dollars: "This run's cap of $1 leaves $0.50 for gemini-4-neon, below the about $0.95 it needs for one more step and an answer". Before, it named the cap and the need in the host's dollars alone, which read as a need nobody had priced. A run without rates keeps the sentence it had.
