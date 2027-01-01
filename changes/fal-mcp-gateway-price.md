---
packages: @parcha/agentrun-serve
kind: fix
---
When a fal MCP server on the model gateway returns no price, eligible jobs use the gateway's unit price for their budget hold. An estimated job priced this way needs a reported cost or verified billed units before a charge is booked.
