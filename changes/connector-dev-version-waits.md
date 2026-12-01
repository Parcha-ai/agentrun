---
packages: repo
kind: fix
---
A release no longer fails when the source connector is at a development or pre-release version such as `0.1.11.dev0`. The connector is left out of that release: the `pypi` job prints a notice and publishes the Python client alone, the GitHub release's notes give no connector install line, and `changes --check` does not call that version stale. A malformed connector version still stops the release, and the client still needs a plain `x.y.z`.
