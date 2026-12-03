---
packages: repo
kind: ci
---
A release no longer waits for the merge queue's archives before it starts building. The verify job builds the tag first, while the queue's `release-archives` job may still run. Then it waits up to 3 more minutes for that job, about what its own checks and verification take, and takes the queue's archives when its build packs each one byte for byte. Before, the gate waited up to 12 minutes ahead of the build, which made a release later than building its own whenever the queue's job finished late. The gate is back to its checks alone, in 10 minutes.
