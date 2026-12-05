---
packages: repo
kind: ci
---
A release's verify job starts with its gate instead of after it, which takes the gate's 20 to 28 seconds off every release. The verify job holds a read token and no secret, and publishes nothing. `publish`, `pypi` and `box` now wait for both jobs, so nothing publishes and no approval is asked for until the gate has passed.
