---
packages: @parcha/agentrun-serve
kind: feature
---
Set `AGENTRUN_ARCHIL_PLACEMENT=workspace=aws-us-east-1` to create new workspace disks in a separate Archil
region. Agent disks can have their own rule. Each disk keeps its region and scope across retries and placement
changes. Older records and uploads use the default region. Invalid rules stop startup, and a missing regional
key prevents access to disks there.
