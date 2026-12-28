---
packages: @parcha/agentrun-serve
kind: fix
---
A media program's file input that can't be used ends the run by a reason that names the input and says which forms a call takes, as `refused`: an empty value, an `http://` address, an unknown object, a file that isn't there, one over 50 MiB, or one that is no media file. No job is made and nothing is charged for that call. It ended as an internal error before.
