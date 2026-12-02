---
packages: @parcha/agentrun-serve
kind: feature
---
Every answer to a request served in a workspace now carries the `AgentRun-Workspace` response header, naming the request's workspace exactly, and `GET /capabilities` says so in `features.workspaces.echoed` (true wherever `enforced` is). A proxy in front of several instances no longer has to trust a cached capabilities answer: once an instance says `echoed`, an answer below 400 without the header, or naming another workspace, came from a server that did not keep the request in its workspace, such as an earlier build reached during a rollback or a mixed-version deploy.
- The header is on JSON answers, a timeline's event stream, a file's bytes, `HEAD`, an idempotent replay and errors alike.
- No answer to a request without the header carries it, nor one refused before it is served in its workspace (a malformed name, no server token, an operation outside the scoped routes).
