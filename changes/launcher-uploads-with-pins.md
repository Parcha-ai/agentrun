---
packages: repo
kind: ci
---
The release uploads the launcher beside the other packages, under its holding tag, when npm accepted every other upload, so npm lists it while it lists serve; its tag still moves only once npm serves it and every package it pins. Until serve is listed, the launcher's exact version fails with ETARGET; `npx @parcha/agentrun` and `@latest` are unaffected. After a refused upload, it still waits for its pins before it goes up.
