---
packages: @parcha/agentrun-serve
kind: feature
---
EXPERIMENTAL: on a workspace disk with a mirror of the run's repository, a pane's first clone borrows from it. Its `.git` names `/ws/repos/<owner>/<name>.git/objects` as its alternates, so it gets the whole history with nothing fetched from GitHub and no token. `push_branch` copies made on the disk borrow from the server's own mount of that mirror. Mirrors are kept in generations: once a mirror passes twice its size when made, a keep makes a fresh one, and an old one is removed only when no workspace borrows from it. An Archil exec can now mount other folders of its disk (`ExecOptions.mounts`), which every other Workspace refuses.
