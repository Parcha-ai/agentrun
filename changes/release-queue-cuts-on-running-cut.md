---
packages: repo
kind: ci
---
The merge queue cuts its commit on the release that release-cut.yml is cutting while the queue runs. That run pushes its tag only once every earlier release has started its uploads, 2 to 18 minutes after the run starts. Until then the queue read the older tag, cut on the release before, and the release built its own archives: beta.228, 230, 234, 235 and 237 did. `release-archives` now reads release-cut.yml's one run in progress on `main`. When its head is a commit before the queue's since the last release, the job tags that commit's release in its own checkout first (`release-cut.mjs --running-cut`, then `--local --running <sha>`), so the queue's three cuts are on it. `release-smoke` does the same before `--previous`, unless GitHub has the tag by then. A failed read or a wrong guess costs the release a build, as before.
