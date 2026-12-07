---
packages: @parcha/agentrun-serve
kind: feature
---
The console can open a learned workflow as a new workflow agent. Each workflow on an agent's Learning tab has an "Open as new workflow" link. It opens the new workflow form in Paste JSON mode, filled with the workflow's `workflow.json` and named after its folder. Saving goes through the same validate and create as any pasted workflow. Where the server cut a value of its own secrets out of the file (`[redacted]`), the form lists that value's path and keeps Create off until each value is set, so a copy never runs with the mark's text in place of a secret. The copy is a separate agent: what the original agent learns later does not change it. A workflow that calls an MCP tool directly is refused when created, as any workflow agent's is.
