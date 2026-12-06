---
packages: @parcha/agentrun-serve, @parcha/agentrun-client, @parcha/agentrun, repo
kind: feature
---
EXPERIMENTAL: a workspace can have one Archil disk of its own (`GET` and `POST /v2/workspace/disk`, `agentrun agents get-workspace-disk` and `ensure-workspace-disk`), laid out as `wt/`, `repos/`, `desk/AGENTS.md` and `agents/<agent>/AGENTS.md` for each unarchived agent. The POST makes the disk when the workspace has none (idempotent by its name, `agentrun-<server id>-w-<workspace>`), waits until Archil reads it available, and lays it out without replacing any file that is already there, so asking again only adds the folders of agents made since. The disk is the workspace's alone: a run of another workspace, or of none, that names it in `archil_disk` is refused at its launch and its claim as a disk Archil does not have. 412 in Mode 1 or at the plan's disk limit, 424 when Archil refuses.
