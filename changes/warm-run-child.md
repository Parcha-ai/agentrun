---
packages: @parcha/agentrun-serve
kind: feature
---
A runner keeps one run process started before its claim (`AGENTRUN_WARM_CHILDREN`, 0 to 16, default 1, 256 MiB each out of the memory budget), with its model libraries already loaded, so a claimed run skips the 2 to 5 s import. Until a claim hands it one, a spare holds no claim, secret or model key; its environment has no key names, its home and temporary folders are `/nonexistent`, it holds no file of the data directory and no listening socket (a live run's viewer socket is opened at hand-off and passed with the claim). A spare runs one run and exits. One that writes on its run channel, sends a message, or exits before a claim has its slot reaped and is replaced after a backoff from 1 s doubling to 60 s.
