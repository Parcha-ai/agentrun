---
packages: repo
kind: ci
---
A pull request runs only the checks its changes need, and the merge queue runs every one. Before, most pull requests ran most of the suite, twice: once here and once in the queue.
- **Tests:** a pull request runs the test files that changed, import a changed file themselves or name it, with a smoke file per package. `pnpm run test:affected` runs the same files locally; `--deep` follows imports all the way, as it did before.
- **Other jobs:** Lean, the console, the image, Docker, Chrome, the package checks and the platform jobs start on a pull request only when their own files change. The Postgres job runs only the picked tests that open the store.
- **The required check:** `verify` now needs every job of `ci.yml` but `lean`, so a red side job no longer reaches `main`. A job left out of a pull request counts as skipped there and must pass in the queue.
