---
packages: repo
kind: ci
---
The release gate finds the CI run of a commit GitHub has not yet indexed by sha: when the sha-filtered listing of ci.yml runs holds none, it reads the newest 100 runs and keeps that commit's. A cut that starts as its commit reaches main is no longer refused with "no push run on main" while the merge-queue run that put it there has passed.
