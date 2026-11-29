---
packages: @parcha/agentrun, @parcha/agentrun-serve
kind: feature
---
`agentrun template apply` grants a package's MCP tools from the command line: `--grant mcp:<toolkit>/<tool>` (repeat it for each tool) adds to the body's `grants`, and `--grant-all` reads the package first (`GET /templates/{template}`) and grants every tool it lists. Before this, a grant needed a hand-written `--body`, and an apply without one made an agent that could call none of its package's MCP tools.
An apply's dry-run plan lists each MCP tool the package names under `mcp_tools`, with `granted` true or false, and carries `warnings`: a `grants` warning (reason `not_granted`) when the apply leaves a tool of a required need ungranted, or grants none of the tools a saved server here serves. The apply itself answers the same warning. A need with no saved server stays `unmatched_mcp`'s to report.
