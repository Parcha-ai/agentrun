---
packages: @parcha/agentrun-serve
kind: feature
---
The MCP endpoint (`POST /v2/mcp`) serves the MCP Tasks extension (`io.modelcontextprotocol/tasks`) to 2026-07-28 clients, and `server/discover` advertises it. A client that declares the extension in its request's `clientCapabilities` gets `runs_start`'s run as a task (`resultType` `task`, `taskId` `run:<run_id>`) and follows it with `tasks/get`: `working` while it runs, `input_required` with a form for a question the run asks (answered with `tasks/update`) or a link to the run's page for an approval or a spend cap, and `completed` with `runs_get`'s answer once it ends (a failed run's result is marked `isError`), or `cancelled`. `tasks/cancel` cancels the run. A task is the run itself, read through its routes with the caller's token. A client that does not declare the extension gets the queued run, as before.
