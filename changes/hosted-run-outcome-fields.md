---
packages: @parcha/agentrun-serve
kind: fix
---
The runner's existing start and end logs include the harness and public model pinned at launch
for workspace-owned runs. Unknown models and harnesses use a fixed label.
Imported runs, external agents and audit shadows stay outside this stream. A failed
run can also show whether a model request was observed on its claim. A first-claim managed
Codex failure with no request observed has its own label. The log carries a fixed
code from the stored end summary and a failure class and no failure text or workspace identifiers.
The existing lifecycle events also mark the telemetry version.
