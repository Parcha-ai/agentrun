---
packages: @parcha/agentrun-computer
kind: feature
---
The Archil host can make a sandbox that reaches only the hosts it is given: `create` takes `egress: { only: ["app.example.com"] }`, exact names. The rule goes out with the create and holds outside the sandbox, whatever runs in it. The create answers once Archil reads that same rule back; otherwise it deletes the sandbox and fails. No provider asks for it yet.
