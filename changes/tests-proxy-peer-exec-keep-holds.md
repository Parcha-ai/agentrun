---
packages: repo
kind: ci
---
The model proxy's peer tests for a child that keeps the session's socket across exec hold it until the test ends, not for 400 ms. On a host whose `/proc` scan took longer than 400 ms, the scan read a child that had already let go, and the tests failed with 200 for an answer that was correct.
