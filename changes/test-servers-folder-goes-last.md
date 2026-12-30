---
packages: repo
kind: ci
---
A test server's own folder is removed at its test file's end, not at the server's stop: a runner a test starts beside the server is stopped after it, and writing into a folder being removed failed the test now and then (`ENOTEMPTY`).
