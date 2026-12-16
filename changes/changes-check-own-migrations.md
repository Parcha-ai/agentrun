---
packages: repo
kind: ci
---
The `changes` check (`scripts/changes.mjs --check`) asks a pull request for a `Migration ... (expand|contract).` line only for the Postgres migrations it adds itself. Before, a pull request on a base older than a migration that main added and a release cut off main then shipped was told to include that migration's line, because the release had already consumed the fragment holding it. Merging main into the pull request was the only way past it. The check now drops a migration the release under HEAD shipped by the same rule it uses for that release's fragments, and a release checked at its own tag still owes the lines for the migrations it ships.
