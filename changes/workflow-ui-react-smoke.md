---
packages: @parcha/agentrun-workflow-ui
kind: ci
---
`verify:packages` installs `@parcha/agentrun-workflow-ui` and `@parcha/agentrun-dsl` from their archives into an empty app on React 18 and another on React 19 (each the newest release of its major), type-checks a page that renders the views under `moduleResolution: NodeNext`, renders the workflow graph in jsdom and checks it draws the workflow's nodes, and audits the views' production dependencies under the same exceptions as the server's. The release preflight requires both renders (`workflowUi` in the runtime smoke).
