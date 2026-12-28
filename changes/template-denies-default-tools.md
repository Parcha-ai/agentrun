---
packages: @parcha/agentrun-serve
kind: feature
---
A template package can make its agent without a tool every agent gets by default: `tool_policy` takes `web_fetch: deny`, `web_search: deny` and `browser: deny`. Apply writes each as `permission: deny` in the agent's `tool_settings`, where its owner can turn it on again, and an agent's export writes it back. The `code-review` template denies all three. Agents already installed stay as they are.
