---
packages: repo
kind: feature
---
`agentrun-connector connect` without `--workspace-id` no longer asks for a workspace when it can tell which one is meant: it takes the workspace this machine last connected to at that origin, else the one the destination's `GET /identity` names as `default_workspace_id`, else the only workspace it lists, each only while the identity still lists it. It still confirms the destination before it connects, and asks for an id as before when none of these applies. `--yes` still needs `--workspace-id`.
