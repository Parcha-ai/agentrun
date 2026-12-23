---
packages: @parcha/agentrun-serve
kind: feature
---
A workflow's steps can now use MCP tools. A `call` node calls one (`tool: "mcp:github/list_issues"`), and an `agent` node's `tools` offers it to that node's model alone. Before, a save refused a workflow that named one.

- No step waits for a person, and an MCP tool asks by default. Allow each tool a step names in `definition.tool_settings`. Until then the save warns, and a run is refused with the tool's name.
- A `call` node's value is the tool's answer read as JSON, or `{text}` where it is not JSON. An answer past 500,000 characters fails the step, and so does one that is an image or a file with no JSON, or one the run's redactor can't show whole (a file's base64 in it, say).
- After a restart, a call to a tool that only reads is made again. A call that may write and got no answer is never sent again: a `call` node's run fails and says which call may have happened, and an `agent` node's model is told that it may have.
- A priced call that the run's cap has no room for waits for a raise, unsent.
- `POST /workflows/validate` also takes the agent's `tool_settings` and `approvals`, so it warns only of a tool the agent does not allow. It no longer warns that the agent's `tools` leave out an MCP tool a step names.
