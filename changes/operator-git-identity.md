---
packages: @parcha/agentrun-serve
kind: feature
---
A run started with `github: "operator"` commits as the GitHub App its token belongs to: its commands get `GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_NAME` and `GIT_COMMITTER_EMAIL` as `<slug>[bot]` at that account's `users.noreply.github.com` address, over any name git's config or command line gives, unless the command's environment sets them already. The server asks GitHub's GraphQL API which App it is (`viewer`, 3 s) once per claim; when GitHub does not say, or the run has a bash policy, no identity is set. A Claude Code terminal of such a run also names the App in its `Co-Authored-By` line, and so asks for the run's token when the terminal starts, not at its first command.
