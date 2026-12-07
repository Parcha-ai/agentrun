---
packages: @parcha/agentrun-workflow-ui
kind: feature
---
`@parcha/agentrun-workflow-ui` (still held) builds what a host installs: `dist/index.js`, one ES module that esbuild bundles from the views (React, the UI packages and `@parcha/agentrun-dsl`'s browser subpaths stay imports), and tsc's declarations with every specifier written so a NodeNext, bundler or browser consumer resolves it. Its entry exports the views a console renders: `WorkflowGraph` and `GraphLegend`, `RunGraphView` with `useRunGraph`, `NodeDrawer`, `WorkflowEditor` and `NodeForm`, the run graph's types and the helpers a host shows beside it, and the client function types each view takes. A DSL subpath that `@parcha/agentrun-dsl` does not publish for a browser fails the build.
