---
packages: @parcha/agentrun-serve
kind: fix
---
An MCP server can no longer be saved under the name of a provider the server absorbs (`AGENTRUN_ABSORBED_PROVIDERS`, compared without case): the save answers 422 `input_invalid` with the name `reserved` and why, and nothing is written, on every path that saves a server. A priced step of an MCP server is booked under the server's name, and a run's cost cap leaves an absorbed provider's steps out, so a server saved under such a name had its owner-set tool prices billed without being held to the run's cap. A server saved under such a name before this change, or one whose name a later configuration starts absorbing, is refused at its next save; rename it.
