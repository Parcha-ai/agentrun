---
packages: @parcha/agentrun-serve
kind: fix
---
A run's file list (`GET /v2/runs/{id}/files`), an agent home's, the workspace disk's and a run's census now ask the run's Workspace for up to 8 folder listings at once, in the order the walk reaches them, instead of one after another. On a remote box, where each listing is a round trip, a tree of 200 folders at 50 ms a listing is listed in about 1.4 s instead of about 10 s. The answer is unchanged: the same files in the same order, the same 2,000-file cap, and the same `complete` and `truncated` flags. A folder that cannot answer still fails the list only when the walk reaches it.
