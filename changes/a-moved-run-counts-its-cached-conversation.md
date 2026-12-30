---
packages: @parcha/agentrun-kernel, @parcha/agentrun-serve
kind: fix
---
A capped run whose cap prices "expected" keeps counting its cached conversation when it moves to another runner, where its request keeps its system prompt: the note that tells it to finish reads what the session's last recorded answer left in the provider's cache, while that cache is warm. What each request is held at does not change.
