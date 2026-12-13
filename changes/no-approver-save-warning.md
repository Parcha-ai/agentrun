---
packages: @parcha/agentrun-serve
kind: fix
---
On a server where no one can answer an approval (accounts off: `AGENTRUN_ACCOUNTS=0`, the API-only profile, a hosted server), saving an agent now warns about each tool whose calls would ask for approval, and names it. Every such call is refused there instead of parking, so the tool never runs. The warning is on `definition.tools[i]`, or on `definition.tool_settings.<tool>` for a tool the agent gets by default and has set to ask. A grant of a whole MCP server or Monid provider (`mcp:<server>/*`) names each tool under it that a setting makes ask, on the grant's field. `bash` counts where the run has no computer (on the runner in Mode 2 it asks first). A default tool the run would not get here (no browser key) is not named. The agent still saves; set the tool to allow or deny to clear it. Agent create, revise and a template apply's plan all warn. A server with accounts on says nothing, since the owner answers in the console.
