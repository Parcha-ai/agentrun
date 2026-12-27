---
packages: @parcha/agentrun-serve
kind: fix
---
A run on Pi goes on when the model refuses a request as too long after one long message. Pi leaves its newest 20,000 tokens out of a summary, by its own estimate of 3.5 characters a token. With one long message at the start and tool results under that estimate, it found nothing to summarise, and the run failed. After such a refusal Pi now summarises everything before its last answer and sends the request again. Every other summary keeps the newest messages as before.
