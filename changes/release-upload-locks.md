---
packages: repo
kind: ci
---
A release holds only its upload jobs: publish, pypi and box each have their own concurrency group in place of one group for the whole run. The next release's gate, verify job and images run while the one before it uploads, and the jobs after the uploads (fresh-install, chart, GitHub release, website) hold nothing. The server image's `:beta` tag only moves forward, as npm's `latest` does. The verify job waits last for every older release's uploads to finish, so the three upload jobs start together under one approval. A cut tags once every release run has started its uploads, so no more than one run waits for a group.
