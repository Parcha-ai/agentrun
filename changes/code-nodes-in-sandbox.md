---
packages: @parcha/agentrun-serve, @parcha/agentrun-dsl
kind: feature
---
A workflow's `code` nodes run in a sandbox of the run's own, never in the server's or runner's process. The first code node a run reaches starts the sandbox (a run that reaches none starts nothing), each node's function runs there with `node`, and the run's end or park lets it go. The sandbox gets no network, whatever the server lets an agent's computer reach. Its time is booked and priced as an agent run's sandbox time is, and a cap with no room for its first stretch parks the run for a raise.
- `AGENTRUN_CODE_NODES_SANDBOX` names the sandbox provider for code nodes; a self-hosted (Mode 1) server falls back to Docker. A hosted (Mode 2) server has no fallback: with none named, a run of a workflow with a code node is refused at its start, `409 agent_not_runnable` with `details.code_nodes_need_sandbox: true`.
- `--allow-code-nodes` (`AGENTRUN_SERVE_CODE_NODES=1`) stays, as an unsafe escape hatch for a self-hosted server: code nodes run in the runner's own process, which is not a security boundary, and the server says so in its log at every start. A hosted (Mode 2) server ignores it.
- A code node's own failure is the same `WorkflowCodeError` it is in process. A node that runs past 30 s, a state or result over 8 MiB, or a sandbox with no `node` fails the run with the new run error code `code_node_failed`, in words naming the node. A value JSON cannot carry (a function, a symbol, a BigInt) is an error rather than a silent drop.
- The DSL exports `transformProgram(source)` and `TRANSFORM_FILES`: a code node's function as a standalone Node.js program with the same shadowed globals and checks as the in-process executor, for a host that runs it in a sandbox through `deps.runCode`.
