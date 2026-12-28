---
packages: @parcha/agentrun-serve
kind: fix
---
Pi now caps failed background compaction summaries at two tries per turn of a conversation. After two background summaries fail in one turn, further background summaries for that conversation are declined until a summary is written or the turn ends. The next message starts with two fresh tries, subagents are counted independently of the main conversation, and blocking summaries, summaries after a request refused as too long, and manual summaries are never declined.
