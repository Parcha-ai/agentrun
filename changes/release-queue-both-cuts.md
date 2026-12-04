---
packages: repo
kind: ci
---
The merge queue's archive job also builds the release cut that follows the earlier unreleased commits, each released alone, under its own tree's name. A release merged right behind another one now uses the queue's verified archives whether or not the two were released together, instead of building and verifying its own.
