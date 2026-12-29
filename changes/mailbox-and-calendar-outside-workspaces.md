---
packages: @parcha/agentrun-serve
kind: fix
---
The server's saved email account and calendar are used only by runs outside a workspace, as its GitHub App is. A run in a workspace is told to connect an app of its own.
