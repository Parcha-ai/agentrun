---
packages: @parcha/agentrun-workflow-ui
kind: feature
---
A new workspace package, `@parcha/agentrun-workflow-ui`, will carry the console's workflow graph, editor and run graph so a host app can install them. It is held for now (`"private": true`): it is built and checked with the workspace, the release does not pack or publish it, and the server's image drops its link. Its imports sit in a new layer, `ui-library`, which may reach the subsystem libraries (the DSL) and nothing else.
