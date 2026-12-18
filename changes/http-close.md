---
packages: @parcha/agentrun-serve
kind: fix
---
Computer, workspace, Composio and fal routes now share the code that cancels work when the request or response closes, with no change in behaviour.
