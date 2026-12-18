---
packages: @parcha/agentrun-serve
kind: feature
---
EXPERIMENTAL: at each pane's claim on a workspace disk, the server keeps the run's repository as a full bare mirror at `repos/<owner>/<name>.git`. It makes the mirror the first time and fetches it after that, with branches and tags only. It never runs gc or prunes, so no object is ever lost. It runs as one Archil exec that mounts only the mirror's folder, with a GitHub App token for that one repository (contents read) on stdin, revoked afterwards. The pane's computer never runs it or sees the token. With no App, in a region with no Archil exec, or when the fetch fails, no mirror is kept and the pane starts as before. Nothing reads the mirror yet.
