---
packages: @parcha/agentrun-serve
kind: ci
---
Each serve test process gets its own temporary folder. The test preload every serve test script loads (`test/fixtures/sqlite-guard-register.mjs`) now sets `TMPDIR` to a fresh folder under the one the process was given, and removes it when the process exits (`test/fixtures/tmpdir-own.mjs`). Test files run in parallel, and each file's store numbers its runs from 1, so two files running a workflow with no data directory both made `<tmpdir>/agentrun-workflow-run-1`. One of them then failed with `EEXIST` (seen in `runner-wf-pause-calls`). `tmpdir-own.test.mjs` starts two processes the way the scripts do and checks that they get different folders, that both can make that run's folder, and that each folder is gone after its process exits.
