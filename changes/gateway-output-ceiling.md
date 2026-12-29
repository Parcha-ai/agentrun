---
packages: @parcha/agentrun-serve
kind: fix
---
A model on a model gateway whose listed output maximum is under 32,000 tokens is now asked for no more than that maximum, and its cap hold is sized to match. Qwen3.8 27B is asked for at most 16,384, so a gateway route that serves it at that limit no longer refuses the request. Claude Code and Goose on such a model are held to the same ceiling.
