---
packages: @parcha/agentrun-serve
kind: fix
---
Pi now makes one summary at a time when a conversation nears its context window. When a tool round finishes with a background summary still in progress and the next request would exceed `contextWindow - reserveTokens`, the round waits for that summary to finish before continuing instead of starting a second blocking summary alongside it. Below the reserve line, the next turn still runs while the background summary is being written; a stop or runner takeover still ends or resumes the wait cleanly.
