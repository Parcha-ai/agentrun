---
packages: repo
kind: ci
---
A file that the server image's console stage needs but does not copy now fails a test on the pull request, without an image build: `docker-context.test.mjs` follows the relative imports of everything the stage copies, types included, and names the missing file.
