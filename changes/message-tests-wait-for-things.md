---
packages: repo
kind: ci
---
Three slow test files on a person's message (`pi-message-row-late`, `usage-pause-wake`, `stop-past-message`) now wait for the thing itself rather than for a fixed time, and end a lost runner's claim on the test store's clock rather than waiting out its lease. Same rows, same assertions, less time.
