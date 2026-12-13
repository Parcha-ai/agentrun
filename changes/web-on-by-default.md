---
packages: @parcha/agentrun-serve
kind: feature
---
The web is on by default, beside the browser: every agentic run gets `web_search` and `web_fetch` whether its agent names them or not, on pi, codex and claude-agent alike, existing agents included at their next run, where an agent that named them would run them here. They are the server's own web tools on the providers Settings → Tools picks, never a catalog's, and a paid search or page read books on the run's ledger and is held to its cap as a named grant's is. To turn one off, set the agent's `tool_settings.<tool>.permission` to `deny`, deny it in the server's tool settings, or deny it for one run at its start.
Where one can't be given (its provider picked `off`, or picked with no key), the run starts without it and its launch keeps why; a run is never refused for a tool its agent did not name. `GET /capabilities` marks both `by_default: true`, so the console's tool list treats unticking one as a deny, as it does the browser. Workflow model nodes never get them.
An agent whose Monid pin holds a search or page-read endpoint now runs the built-in tool in that endpoint's place, as an agent that named `web_search` or `web_fetch` already did, so a run is never handed two searches; to keep the Monid endpoint, deny the built-in tool.
