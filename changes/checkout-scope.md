---
packages: @parcha/agentrun-serve
kind: fix
---
Anonymous repository checkouts on Archil use a separate warm copy from checkouts with a GitHub App token. A pane run without a repository token skips mirror discovery.
