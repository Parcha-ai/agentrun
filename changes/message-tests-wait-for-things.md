---
packages: repo
kind: ci
---
Three slow test files on a person's message (`pi-message-row-late`, `usage-pause-wake`, `stop-past-message`) take less time, with the same rows and assertions: they wait for the thing itself where there is one, end a lost runner's claim on the test store's clock instead of waiting out its lease, and use shorter waits where a row shows that nothing more happens.
