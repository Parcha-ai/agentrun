---
packages: @parcha/agentrun-serve
kind: docs
---
Agent creation no longer says that claiming credits is optional or that confirming a plan always starts the build. On a hosted server where the plan card says the build needs credits, confirming does not build: the person claims credits or adds funds, then continues from the plan card. The coding-agent adapter builds right after confirmation only when the person can build now, and otherwise waits for **Continue building**. Local and self-hosted servers are unchanged. Release 2.4.2.
