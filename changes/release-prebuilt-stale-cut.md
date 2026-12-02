---
packages: repo
kind: ci
---
The release gate no longer waits for the merge queue's archives when they must be of another tree. If the release before this tag was cut after the queue's cut step started, the queue cut without that release, so with another version and tree. The gate now says so at once, and the verify job builds the archives as it did before, without first waiting minutes for the queue's job to finish.
