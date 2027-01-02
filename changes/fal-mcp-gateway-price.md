---
packages: @parcha/agentrun-serve
kind: fix
---
When a fal MCP server on the model gateway returns no price, eligible jobs use the gateway's unit price for their budget hold. A reported cost or verified billed units settle the job. Without either, an exact price still counts after a lost reply, while an upper bound stays a reservation.
