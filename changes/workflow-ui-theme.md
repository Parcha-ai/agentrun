---
packages: @parcha/agentrun-workflow-ui
kind: feature
---
The Tailwind theme the console and the workflow views draw with, and the workflow graph's rules (`svg.wf` and `.wf ...`), moved into `packages/workflow-ui/src/styles` (`tailwind-preset.mjs`, `graph.css`), unchanged. The console's `tailwind.config.ts` takes the preset whole and its stylesheet imports `graph.css`, so its built CSS holds the same rules; the package's own stylesheet will be built from the same two files.
