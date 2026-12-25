---
packages: @parcha/agentrun-kernel, @parcha/agentrun-harness-claude
kind: fix
---
A Claude Code sub-agent that reads several long results at once no longer gives up with "Autocompact is thrashing" on a context window of up to 200,000 tokens, and no longer sends a request larger than the window. Each sub-agent's results of one turn now take at most half of what its own window has left, as the main conversation's do. What is cut says so and where to read on. Larger windows and the other harnesses are unchanged.
