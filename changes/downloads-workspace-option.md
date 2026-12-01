---
packages: @parcha/pi-browser
kind: breaking
---
`createBrowserExtension`'s `workspace` option now returns a `DownloadsWorkspace` (read, stat, mkdir, write, writeNew, remove, each relative to the workspace), not a folder's path, and `fetchDownloads` takes one as its `workspace`. A host passes its own guarded workspace; a test can wrap a folder. `browser_upload` is listed only when the host passes `files`, since `workspace` no longer gives a default: pass `files: workspaceFiles(folder)` to keep it. A `downloads/manifest.json` that is a link, even to a file in the workspace, is now refused: replace it with the file itself.
