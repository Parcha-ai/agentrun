---
packages: @parcha/agentrun-workflow-ui
kind: feature
---
The console's workflow views (the graph, the editor, the node forms and the run graph) moved from `apps/console/src/workflow-ui` into `packages/workflow-ui/src`, unchanged. The console still imports them as `@/workflow-ui/...`, through a path alias to the package's sources, and resolves the npm packages they import from its own install. The package is still held and its entry exports nothing yet.
