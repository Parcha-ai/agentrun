---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
Add optional live capacity checks to computer discovery and use the same evidence to choose among ordered GPU requests. Lambda discovery includes every GPU instance type. Daytona lists every on-demand GPU type and count with available sandboxes. Both mark shapes the adapter cannot launch with `startable: false`. WebSocket upgrades now pass through a Lambda computer's authenticated port. A Lambda start may take up to 30 minutes, still bounded by the caller's limit, and a start that times out while Lambda is still booting says so.
