---
packages: @parcha/agentrun-serve
kind: feature
---
EXPERIMENTAL (`hold_tui: "codex"`): the E2B Codex template built by `scripts/build-e2b-codex.mjs` now warms Archil's client, its helper and the baked computerd as well as Codex, in each box resumed from it. Each file is read as eight reads at once, at normal priority. A box resumed from a template loads its disk lazily, and one reader of a 321 MB Codex took about 4.2 s where eight took about 0.7 s. The template's name gains an eight-digit hash of what the script adds (the unpack and the service), so a changed service is a new template.
