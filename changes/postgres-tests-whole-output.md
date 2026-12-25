---
packages: repo
kind: ci
---
The Postgres test jobs, and the Codex adapter's suite under the script jail, end their log with every failed test, its error and the totals, however slowly the log is read, and keep each result by name as an artifact. A job whose results are not whole, such as a test file that ended before its last test, now fails instead of passing. The Lean job asks again for its installer when the download answers with a server error.
