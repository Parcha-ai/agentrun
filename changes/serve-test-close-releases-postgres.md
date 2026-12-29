---
packages: @parcha/agentrun-serve
kind: ci
---
The tests of what a runner lets go of as it closes also run on Postgres. They, and the tests of a browser that is a run's computer, end each runner before its store closes and its folder is removed.
