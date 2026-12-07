---
packages: repo
kind: ci
---
The release workflow's `website` job now closes the import pull requests it replaces. An import replaces the website's whole docs snapshot, so only the newest one is worth merging. Once a release's import is open, the job reads the open pull requests again, and the website App's bot comments "Superseded by #N" on each of its own imports older than the newest one open and closes it; the branches stay. Two release runs that overlap leave only the newer import open. An older import that holds a commit from anyone else, such as a fix a person pushed, stays open, and the job names it. A person's own import pull request is never closed. A release that finishes after a newer one opens nothing when the website's `main` or an open import of the bot already has the newer release, so a late run can't take the docs back. A re-run closes whatever an earlier run left open. Before, every release left its import open, and 322 had piled up.
