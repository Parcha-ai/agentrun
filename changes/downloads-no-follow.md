---
packages: @parcha/agentrun-serve, @parcha/pi-browser
kind: fix
---
`browser_downloads` on a Mode 1 run writes into the run's folder only through the run's Workspace, which follows no link and never waits on a FIFO. A computer that shares the folder can no longer send a download, the manifest or the lock outside it by swapping `downloads/` for a link while the call runs.
- `downloads/` that is a link or a file is refused before anything is written, and the call says why. So is a `downloads/manifest.json` that is not a regular file (a FIFO, a link, a folder): it is opened without blocking, checked, and refused at once, never read through.
- Each file is placed under a name no other file holds, with no temporary file beside it. A name taken by other bytes gains the file's digest, as before.
- When a claim ends, everything in the run's scratch folder (the CLI's working directory) is removed, its links removed and never followed. A file another writer left there no longer reaches the next claim's CLI. The scratch is kept only while a later claim's own folder is in it, and that claim's end removes it.
