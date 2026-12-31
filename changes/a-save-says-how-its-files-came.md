---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: feature
---
The step line of a folder's save (`computer.sync`) says more of the reads it made in the computer: `list_ms`, how long it took until the folder was listed whole; `files`, how many files came whole; `requests`, how many requests the save sent; `slowest_ms`, the longest one took; and `way`, whether the files came as one downloaded copy (`copy`), over the computer daemon's own line (`line`), or some each way (`both`). A save that runs longer than 3 seconds sends one ping beside its reads and says how long it took (`ping_ms`, or `none` where it had no answer within 5 seconds or before the save ended). Of the calls to the store it says how many were answered (`store_calls`), for how long at least one was out (`store_ms`) and, where some broke off, how many had been answered at each break (`broke_after`).
