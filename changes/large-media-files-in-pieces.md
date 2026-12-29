---
packages: @parcha/agentrun-serve
kind: fix
---
Large media files are read in pieces. A media program's file over 32 MiB (an output of up to 200 MiB, an input of up to 50 MiB) no longer fails the run once its model has finished. An output that can't be read back is collected again from the same job, up to three times, and never made again; one that still can't be read ends the run by a reason that says the file is in the run's files. An output over 200 MiB ends it by a reason that names the limit, as `refused`.
