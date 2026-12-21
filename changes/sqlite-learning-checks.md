---
packages: @parcha/agentrun-serve
kind: fix
---
SQLite stores now require learning item and save versions of at least 1 and valid JSON in non-null learning item writers. The server refuses the upgrade if it finds invalid rows and reports counts and read-only queries to locate them. After upgrading to SQLite schema 20, restore a pre-upgrade backup to downgrade.
