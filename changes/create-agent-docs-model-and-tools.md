---
packages: @parcha/agentrun-serve
kind: docs
---
`POST /v2/agents` now says what the server does with a definition. It said a model is refused with `422 input_invalid` and tool names are not checked at create. The definition takes every field `DefinitionInput` lists, `model` among them, and a tool the server cannot grant (a name that is no tool here, or an MCP tool its server does not list) is `422 input_invalid` naming `definition.tools[i]` at create, with nothing created. A run still checks that each tool is bound (`409 agent_not_runnable`).
