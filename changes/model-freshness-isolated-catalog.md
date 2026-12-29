---
packages: repo
kind: ci
---
`scripts/model-freshness.mjs` no longer runs npm's latest pi-ai on a developer's machine. Run locally, it installs that release with its scripts off and reads the model catalog in a Docker container with no network, no home folder, no capabilities and a read-only filesystem. Without Docker it reports that the catalog was not read and points to `--catalog <file>`, the workflow's `latest-catalog` artifact. `--catalog-out` now runs only in GitHub Actions, where the workflow's secret-free job uses it.
