---
packages: @parcha/agentrun-serve
kind: ci
---
Two tool-quota gate tests no longer assume the first of two calls made at once is the first through the store: on Postgres either call's reads may land first. The check test pairs each check with its call by URL, and the slot test frees whichever call took the slot.
