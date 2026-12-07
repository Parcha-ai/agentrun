---
packages: @parcha/agentrun-serve
kind: feature
---
The server logs pending runner-breaking migrations when it upgrades an existing Postgres store and tells operators how to restore the previous version. Back up your Postgres store before upgrading to a release that applies one of these migrations.
