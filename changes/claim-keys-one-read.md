---
packages: @parcha/agentrun-serve
kind: fix
---
A run reaches its first model request sooner. Its runner used to read each server key a run might be handed from the store one row at a time, about fifty reads one after another before the run's process started; it now reads those rows in one query (the store's new `sealedKeys.getMany`), and the same rows as before. The runner's first reads of a claim (the run's row and revision, its launch, the sealed secrets its redactor holds, the saved gateway) and its read of the run's own model key now run at once instead of one after another. With the store 5 ms away, the claim's key step went from about 290 ms to about 19 ms.
