---
packages: repo
kind: ci
---
`@parcha/pi-browser`'s tests, in the test shards and in the `real-chrome` job, keep each test's name, result and time for 7 days like every other test job's, and a test file that exits with 0 before its last test fails the run.
