---
packages: @parcha/agentrun-serve
kind: feature
---
Every span of a run's GenAI trace names who the run was started for on `agentrun.caller`: its launch's caller (`token:<id>`, `token:<id>/<name>` for the person a backend names in `AgentRun-Caller`, `key:<id>`, `trigger:<id>`), on the run's `invoke_agent` span and each of its `chat` and `execute_tool` spans, on every loop (pi and CLI harnesses, workflows, backend SDK runs, native jobs, and a run in its own process, whose caller its runner reads from the launch). A run with no caller has none. The caller holds ids alone and goes through the runner's redactor as an agent's name does. A trace reader can now tell one person's runs from another's when a backend starts every run on one server token.
