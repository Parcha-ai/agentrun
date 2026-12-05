---
packages: @parcha/agentrun-serve
kind: fix
---
EXPERIMENTAL (a Codex pane): on a server that reaches OpenAI only through OpenRouter (`OPENROUTER_API_KEY`, no `OPENAI_API_KEY`), a Codex pane of an OpenAI model starts and runs it on OpenRouter, priced at OpenRouter's catalog price, as a headless Codex run does. Before, the pane's price lookup asked for the model under OpenAI's own name, which needs OpenAI's key, and the start failed with "No OpenAI key here for openai/<model>".
