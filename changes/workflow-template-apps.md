---
packages: @parcha/agentrun-serve
kind: feature
---
A workflow template can now use MCP tools. Its manifest lists them under `mcp`, as an agent template's does, and its steps name them `mcp:<toolkit>/<tool>`. Before, a workflow package with `mcp` was refused.

- An apply maps each toolkit to the server saved for it and writes the steps on that server. Every toolkit a workflow package lists is required.
- A tool granted at apply is allowed for the agent, since no step waits for a person. One left ungranted is denied, and the agent's runs are refused with its name until the owner allows it.
- `agentrun template validate` refuses a tool that a step names and `mcp` does not list, and one that `mcp` lists and no step names.
