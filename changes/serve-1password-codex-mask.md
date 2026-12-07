---
packages: @parcha/agentrun-serve
kind: feature
---
A Codex pane's command output is cut of the 1Password values granted to its agent, as the other panes' is. Each chunk a command prints through Codex's exec-server, which the runner relays (`onepassword/codex-secrets.ts`), is put as `*`s of each value's length before Codex, its model or the TUI gets it, whether it comes as a `process/output` notification or in a `process/read` answer. A person's `!command` and a view's command, which the session's front runs, are cut the same way. Every value granted is read at the claim's start, so a key an earlier command saved in the workspace is cut too. A file Codex reads itself (an @-mentioned file, a patch's read) gets the file as it is, so a patch never writes `*`s over a key. Codex commands can't ask for keys yet: that comes next.
