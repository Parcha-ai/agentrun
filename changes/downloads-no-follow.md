---
packages: @parcha/agentrun-serve, @parcha/pi-browser
kind: fix
---
On a Mode 1 server, `browser_downloads`, a run's checkout and the delete of a run or an agent write and remove in the run's folder only through the run's Workspace, which follows no link and never waits on a FIFO. A computer that shares the folder can no longer send a download, the manifest or the lock outside it by swapping `downloads/` for a link while the call runs.
- `downloads/` that is a link or a file is refused before anything is written, and the call says why. So is a `downloads/manifest.json` that is not a regular file (a FIFO, a link, a folder): it is opened without blocking, checked, and refused at once, never read through.
- Each file is placed under a name no other file holds, with no temporary file beside it. A name taken by other bytes gains the file's digest, as before.
- A Mode 1 checkout (`checkout: pull_request` or `repository`) is made in a private folder of the server's, then copied into `repo/` through the run's Workspace. A computer kept from an earlier claim can no longer send the checkout outside the run's folder by swapping `repo/` for a link while it lands. A link in the repository's tree is checked out as a plain file holding its target, with `core.symlinks` false in `repo/.git/config`. A `repo/` that is itself a link is left as it is, and the run is told there is no checkout. Mode 2's checkout is unchanged.
- Deleting a run or an agent removes its folders on this machine through held folders and follows no link. A DELETE that a computer still sharing the run's folder changes mid-way is `503`, and the next DELETE finishes it.
- When a claim ends, everything in the run's scratch folder (the CLI's working directory) is removed, its links removed and never followed. A file another writer left there no longer reaches the next claim's CLI. The scratch is kept only while a later claim's own folder is in it, and that claim's end removes it.
