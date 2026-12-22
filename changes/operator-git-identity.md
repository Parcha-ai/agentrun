---
packages: @parcha/agentrun-serve, @parcha/agentrun-harness-claude
kind: feature
---
A run started with `github: "operator"` commits as the GitHub App its token belongs to: its commands get `GIT_AUTHOR_NAME`, `GIT_AUTHOR_EMAIL`, `GIT_COMMITTER_NAME` and `GIT_COMMITTER_EMAIL` as `<slug>[bot]` at that account's `users.noreply.github.com` address, over any name git's config or command line gives, unless the command's environment sets them already. The server asks GitHub's GraphQL API which App it is (`viewer`, 3 s) and keeps the answer for the claim. When GitHub does not say, it asks once more; a second failure logs one line and sets no identity until the run's next token, which asks again. A run with a bash policy gets no identity. Neither Claude Code nor Codex is told to add a co-author line of its own: the Claude adapter now sets `includeCoAuthoredBy: false`, as the Claude Code terminal already did. A trailer a person or a repository asks for is written as asked.
