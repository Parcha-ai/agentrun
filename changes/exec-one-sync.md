---
packages: @parcha/agentrun-serve
kind: fix
---
A command a run's tools run in an Archil computer (pi's `bash` among them) waits for one sync of the run's folder, at its end, instead of three. Its start and its reads leave their syncs in the background (`sync: "background"`); its `process.wait` still waits for the folder to be durable before the command answers, so what the caller is told is as durable as before. On E2B each sync waited is a round trip to the box and an Archil flush: a `bash` call took about 800 ms where the same command in a local container takes about 25 ms.
