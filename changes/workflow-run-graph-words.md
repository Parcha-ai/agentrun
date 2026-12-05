---
packages: @parcha/agentrun-serve
kind: fix
---
The console's workflow run graph says two things more plainly. A map item judged with no route shows its answer beside the probability ("no 0.92"), where before its cell showed a bare "0.92" that read like 92 % yes. A call a sibling's failure cut reads "Stopped when item 3 (no-such-file.pdf) failed." in the node drawer, naming the failed item of its map (or the failed node outside one), where before it read the tool's own "Stopped: The operation was aborted".
