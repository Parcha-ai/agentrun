---
packages: @parcha/agentrun-serve
kind: feature
---
EXPERIMENTAL: the server can hand a pane's folder on a shared workspace disk to a new pane once the box that held it is dead (`workspace/folder-takeover.ts`). It revokes the old holder's Archil write delegations on the folder and under it only when Archil lists every one of them as orphaned and the box's provider confirms the box is gone. A live holder, or an orphaned one whose box is only paused, keeps the folder, and nothing is revoked. Nothing calls it yet; the shared box mount will.
