---
packages: @parcha/agentrun-serve
kind: fix
---
A message that brings an MCP server's sign-in is now answered while the run is open in a terminal. The run parks and its next claim takes the message, instead of holding it until the terminal closes; the terminal is told the session stopped and may attach again.
