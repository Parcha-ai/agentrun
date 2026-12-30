---
packages: @parcha/pi-browser, @parcha/agentrun-serve
kind: fix
---
A run's live screen comes back by itself after its connection is lost, as when the server is replaced during a release: it says it is reconnecting, waits up to two minutes in all for the server to answer and to reach the run, and opens the same session again. Input made meanwhile is never sent. A session that has ended, or a minted viewer link past its five minutes, says to open the live view again, as before.
