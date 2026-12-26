---
packages: @parcha/agentrun-serve
kind: fix
---
A pull of a local model that the Ollama here is too old for now says so in plain words: `Ollama 0.24.0 is too old for inkling-2-mini. Update Ollama from https://ollama.com/download, then pull inkling-2-mini again.` Before, the pull failed with Ollama's raw `pull model manifest: 412: …` text, which names neither the version running nor what to do. The words name the version the model needs only where Ollama names it (Ollama 0.40.0 and later check the model's `requires` themselves and say `model requires ollama version vX.Y.Z or newer`); the registry's 412 names none, so neither does AgentRun. Where the registry says the version needed may be a pre-release, the words point to Ollama's releases page. Any other pull failure keeps Ollama's words.
- The Free local model card now recommends `inkling-2-mini` from Ollama 0.40.18, not 0.40.17. That is the `requires` value in the model's config in Ollama's registry, and Ollama 0.40.17 refuses the pull. On Apple silicon with Ollama 0.40.17, the card now recommends `qwen3:8b` and says to update Ollama to 0.40.18 for `inkling-2-mini`.
