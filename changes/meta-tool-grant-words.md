---
packages: @parcha/agentrun-serve
kind: fix
---
An agentic agent's save that grants `codemode`, `tools_search` or `tools_call` (`definition.tools`) is refused in words that say what the tool is: a host tool over the run's own tools, which no agent names and Settings → Tools or the agent's `definition.tool_settings` sets. One that grants `pdf_pages` or `llm` is refused saying it runs only in a workflow's call node. Both answers carry `fix`: remove it from `definition.tools`. Before, each was refused as "is not a tool here", though `GET /v2/capabilities` lists all five in `tools`, flagged `meta` or `call_only`, so a client that built its form from that list offered a tool the save then called unknown. The refusal is still 422 `input_invalid`, reason `not_an_option`, at the same field. A client that offers tools from capabilities leaves out each one flagged `meta` or `call_only`.
