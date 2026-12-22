---
packages: @parcha/agentrun-workflow-ui, @parcha/agentrun-serve
kind: feature
---
The workflow editor finds an MCP server's tools for a step, and lets each one run without asking.

- In the console, a step's Tools and a call's Tool have **Find an app's tool**: search every saved MCP server's tools and pick one. The step and its card then show the tool by its title, and a call gets a field for each argument, called by the title its schema gives. A list or an object is typed there as JSON. An argument that takes text or something else has a choice for each, so text that looks like JSON stays text.
- **App tools**, above the graph, lists every tool the steps use. Allow each one there: it saves with the workflow, and the server's check follows it as you edit.
- `@parcha/agentrun-workflow-ui`: `nodeFormOptions.findTool` draws the host's own control to find a tool, a `capabilities.tools` entry takes a `title`, and `AppToolAccess` and `workflowMcpTools` are exported. `validate` may be given the agent's `tool_settings` and `approvals`.
