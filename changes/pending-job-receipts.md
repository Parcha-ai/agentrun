---
packages: @parcha/agentrun-kernel, @parcha/agentrun-serve
kind: fix
---
After a runner interruption, a submitted fal MCP job with an estimated cost keeps its budget reservation. Usage stays unpriced until a later poll reports a charge for that job. Each job in a batch recovers independently.
