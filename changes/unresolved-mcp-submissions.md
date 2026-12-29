---
packages: @parcha/agentrun-serve
kind: feature
---
On takeover, the runner counts tagged metered MCP submissions it held open without a receipt only when it successfully loads and saves the ledger. A flush alone records nothing. The count can include jobs that never reached the provider.
