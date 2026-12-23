---
packages: @parcha/agentrun-harness-acp
kind: fix
---
A tool call from an ACP agent is no longer lost when the agent's model took about 6 seconds before it. The session's MCP server closed a connection idle that long, at times just as the next call arrived on it: Muse Code then told its model that the tool failed (`MCP HTTP request failed: error sending request`), and the tool never ran. The server now keeps an idle connection open until the session ends.
