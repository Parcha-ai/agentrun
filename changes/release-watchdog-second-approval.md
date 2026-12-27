---
packages: repo
kind: ci
---
The release's PyPI watchdog no longer counts the wait for the approval of `pypi` as time in the queue, in any attempt. `pypi` asks for an approval of its own, and in a later attempt GitHub also keeps the passed `publish` job with its first start time, so an approval 15 minutes or more late could cancel the run. Once the watchdog has seen `pypi` wait, its queue time starts at the first read that finds it queued. A `pypi` job queued for 15 minutes is still cancelled.
