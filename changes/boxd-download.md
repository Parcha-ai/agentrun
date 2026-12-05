---
packages: @parcha/agentrun-computer
kind: feature
---
boxd computers now have a download, through the SDK's `machines.fs.readStream`. A file read past one chunk and a `tar.pull` come through it instead of exec's stdout, which carries about 0.3 MB/s on boxd: a 10 MiB read took 36 s. boxd's file API reads as the machine's user, the user exec runs as, which is the user the read copy is given to. The stream is read a chunk at a time and stopped, which cancels boxd's transfer, at the chunk that takes it past the copy's size (a `limit` error), at the caller's abort, or once the call's bound has passed. A download that fails (an older boxd agent with no file API, say) leaves the read to the daemon, as before, and is said on the provider's `onNote`.
