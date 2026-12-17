---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
Add optional live capacity checks to computer discovery and use the same evidence to choose among ordered GPU requests. Lambda discovery includes every GPU instance type. Daytona lists every on-demand GPU type and count with available sandboxes. Both mark shapes the adapter cannot launch with `startable: false`.
