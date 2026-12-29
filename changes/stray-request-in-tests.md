---
packages: repo
kind: fix
---
Tests only: four loopback stand-ins in the `agentrun` package's tests no longer count a bare `GET /` or `HEAD /` as a request of the code under test, so a program that probes each new loopback port can't turn those rows red.
