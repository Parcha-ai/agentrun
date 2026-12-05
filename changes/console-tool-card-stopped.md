---
packages: @parcha/agentrun-serve
kind: fix
---
A run's node drawer shows a call that was cut off (status stopped) with what cut it in muted text, as "Stopped: <words>", instead of in the red used for a failure. Those words are usually a sibling's failure, so the call itself is no longer drawn as if it failed. A cut code node, which records only the word "stopped", reads "Stopped before it answered." A failed call's error stays red.
