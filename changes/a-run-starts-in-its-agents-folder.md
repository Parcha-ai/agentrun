---
packages: @parcha/agentrun-serve, @parcha/pi-browser
kind: feature
---
Experimental, off by default: with `AGENTRUN_ONE_FILE_SYSTEM=1` a new run starts in its agent's folder, which its other runs share and which stays between them, and keeps what is only about it in a folder of its own inside. It covers Docker computers that mount the folder from the server's disk. Turn it on only where all of an agent's runs may read each other's files.
