---
packages: @parcha/agentrun-dsl
kind: docs
---
The author skill's language reference no longer says that a model node without `tools` gets every tool the host allows. Hosts differ: the AgentRun server gives such a node no tools, while a host built on `createHarnessRunner` gives it every tool registered with it. The reference now tells authors to name the tools a node needs, or `[]`, so a workflow behaves the same on every host.
