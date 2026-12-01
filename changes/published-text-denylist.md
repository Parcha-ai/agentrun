---
packages: repo
kind: ci
---
One denylist, `scripts/published-text.denylist`, says what published text never holds (internal ticket ids and hostnames, machine paths, internal product names, hosted-only scopes and billing words, a bot-to-owner table), and `scripts/published-text.allowlist` holds the reviewed exceptions, each with its reason. The source export and the packed packages' check refuse a file with a finding no exception covers, and `scripts/published-text.test.mjs` scans every tracked text file (the READMEs, docs, shipped skills and `llms.txt` among them) and every string of the served OpenAPI document, and fails on an exception that no longer covers anything. Existing hits in the changelogs, comments, tests and the serve README are reworded.
