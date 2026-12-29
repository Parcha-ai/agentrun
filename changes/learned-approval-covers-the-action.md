---
packages: @parcha/agentrun-serve
kind: fix
---
Approving a learned workflow now covers only the MCP actions its card shows: the tool, with the arguments as the workflow writes them, each `{name}` filled in as it runs. A call inside the workflow to the same tool with any other fixed argument asks for its own approval. Before, the approval covered every call of a tool the card named, whatever its arguments.
