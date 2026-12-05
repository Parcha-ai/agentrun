---
packages: @parcha/agentrun-serve, @parcha/agentrun-client
kind: feature
---
The served OpenAPI document says who each operation is for: `x-agentrun-audience` is `customer`, `owner` or `machine` (`operator` is reserved for a hosted deployment's document). The client generator reads it in place of the hand-kept omit list.
- The nine owner operations that only the console's password session makes (the auth session, MCP private hosts, approval answers, learning file approve and restore, learned-workflow replay, a run's browser and computer views, browser hand-back) are marked `x-agentrun-browser-only` with why. As with the other browser-only routes, the TypeScript and Python clients get no method for them, the CLI gets no command, and both clients' operation tables list them, so a raw call is still sent as the document says.
- The machine operations the clients already had (the source connector's protocol, the SDK's and CLI learning's run reports, the Composio and GitHub returns, the health probe) stay in the clients for now. Webhooks, computer pairing and attach, the hosted daemon download and the MCP sign-in return were never in them and still aren't.
