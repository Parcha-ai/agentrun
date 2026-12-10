---
packages: @parcha/agentrun-serve
kind: feature
---
The browser is on by default: every agentic run gets the `browser` tool whether its agent names it or not, existing agents included at their next run, where an agent that named it would run it (the server holds a Browserbase or Kernel key, and its place takes it). To turn it off, set the agent's `tool_settings.browser.permission` to `deny`, or deny it in the server's tool settings.
Where it can't be given (no browser key, or a sandbox place, which does not take the browser yet), the run starts without it and `GET /runs/{run_id}/browser` answers `off` with why; a run is never refused for a tool its agent did not name. An agent that names `browser` keeps today's checks: a warning at its save and a `409` at a run until the server has a key. `GET /capabilities` marks the browser `by_default: true`, and the console's default tools for a new agent read the server's runner-only rule from capabilities. Workflow model nodes never get it.
