---
packages: @parcha/agentrun-kernel, @parcha/agentrun-harness-claude
kind: fix
---
A long Claude Code turn that reads several long results at once no longer ends with "Autocompact is thrashing" on a model with a context window of up to 200,000 tokens. Those results could fill the window in the first or second turn after every summary, and Claude Code gives up after three such refills in a row. One turn's results now take at most half of what the window has left. More results are cut when several are asked for at once; each cut result says so and where to read on. Larger windows and the other harnesses are unchanged.
