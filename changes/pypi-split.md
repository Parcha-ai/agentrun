---
packages: repo
kind: ci
---
The release builds the Python projects in a job with no token, from build tools installed by their SHA-256, smokes the wheels in a job with no permissions, and uploads them from a `pypi` job that holds only the trusted-publishing token, checks every archive against the build's SHA-256 manifest, and runs no Python, pip or checkout. The `pypi` approval now comes after the build and the smoke pass.
