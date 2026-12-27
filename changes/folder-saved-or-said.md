---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: fix
---
A run's folder of many files is saved. A synced folder holds up to 200,000 entries (files, directories and links; it was 20,000), so an install of a large dependency tree is kept like any other work. `files.list` takes `after`, the path of the last entry of the page before, and reads on from there: a listing costs each entry once, however many pages it has. A daemon from before that is paged by `offset`, as until now.

A save that failed is made once more before the call it belongs to answers. A folder mounted from an Archil disk makes its last save before the run's end is written, as a synced folder does, so one that did not land is said on the run (`folder_sync_failed`), never on the runner's log alone.
