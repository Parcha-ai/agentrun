---
packages: @parcha/agentrun-serve
kind: fix
---

In AgentRun's image, Grok Build and OpenCode run only where each run has a user of its own. A server whose runners run every run as one user lists both as unavailable and refuses a start, a message and a runner's claim of them in the same words: "This server runs all runs under one user. Grok needs a user of its own for each run." Runs already there stay readable.
