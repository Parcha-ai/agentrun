---
packages: @parcha/agentrun-workflow-ui
kind: feature
---
`@parcha/agentrun-workflow-ui` is no longer held: a release publishes it with the other packages, at the workspace version, as a public beta. A host app installs it with `@parcha/agentrun-dsl`, `react` and `react-dom` (18 or 19), imports `@parcha/agentrun-workflow-ui/styles.css`, and renders the graph, the editor and a run's graph inside an element with the `agentrun-wf` class.
