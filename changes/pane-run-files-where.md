---
packages: @parcha/agentrun-serve
kind: fix
---
A pane run's Files tab in the console no longer says "This run wrote no files" when its session wrote some. A pane works in its agent's folder, which every session of the agent shares and which stays after the run, not in a folder of the run's own, so the run lists none. The tab now says that. When the workspace has a disk, it also gives the commands that list and read the folder (`agentrun fs ls --under agents/<agent>/workspace`, `agentrun fs cat …`) and links to the Workspace page's disk.
