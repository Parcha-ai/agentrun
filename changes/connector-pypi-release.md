---
packages: repo
kind: ci
---
The release publishes the source connector, `parcha-agentrun-connector`, to PyPI from the same `pypi` job as the Python client, by the same trusted publishing under the same approval. `scripts/python-release.mjs` takes `--project python|connector` and checks either project the same way: a plain `x.y.z`, the archives against the tree file for file, `twine check`, a clean-venv smoke with the network refused, and a version PyPI already holds published again only when its wheel is this build's. `node scripts/changes.mjs --check` holds the connector's version to the client's two rules, the release notes give its install line, and the release pull request may move its version. The first release that carries it needs PyPI's pending publisher for the project and moves `connector/pyproject.toml` from its development version to `0.1.11` (docs/releasing.md).
