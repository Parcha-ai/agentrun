---
packages: @parcha/agentrun-serve
kind: fix
---
A ChatGPT sign-in whose model list OpenAI doesn't answer now offers `chatgpt/gpt-6.2-sol` and `chatgpt/gpt-6.2-astra` beside the GPT-6.1 and GPT-6 models. Before, the fallback list stopped at `gpt-6.1-sol`, `gpt-6.1-terra` and `gpt-6-luna`, so `pi` and `codex` listed no GPT-6.2 model in `ready_models` and a run that named one was refused. OpenAI's Responses API takes both on a plan token. A sign-in whose list OpenAI does answer is unchanged.
