---
packages: @parcha/agentrun-serve, @parcha/agentrun
kind: feature
---
The Model picker lists each vendor's current models from pi-ai's catalog instead of a hand-kept list. A vendor's featured models come first (Claude Sonnet, Opus, Haiku and Fable; GPT-6.2 Sol and Astra, GPT-6.1 Terra and Sol, GPT-6 Luna; Gemini 4 Neon, Carbon, Hydrogen and Argon; Grok 4.7; DeepSeek Flash and V4 Pro; Particle-1). The rest of the vendor's current chat models follow. A model is left out if it is dated (`-20251001`), a preview, or an earlier version of a family the catalog lists later (`claude-opus-5` when `claude-opus-5-5` is listed). A model pi-ai adds reaches the picker with the pi-ai release that lists it.
- Google Gemini (`GEMINI_API_KEY`), xAI (`XAI_API_KEY`) and DeepSeek (`DEEPSEEK_API_KEY`) are model keys. They can be saved in Settings → Model keys or set where AgentRun starts, and they run on pi. Their defaults are `google/gemini-4-neon`, `xai/grok-4.7` and `deepseek/deepseek-flash`. Through OpenRouter, their models are offered under OpenRouter's names.
- A direct key wins the default over OpenRouter's. A server with no `AGENT_MODEL` that held one of these keys and OpenRouter's (and no Anthropic, OpenAI or Particle key) now defaults to that vendor's model instead of `openrouter/openai/gpt-6.1-terra`.
- On the runner, pi sends a model on another vendor's Responses API (xAI's) through the model route's translation. Before, it went to OpenAI's Responses route, which refuses any vendor but OpenAI's.
