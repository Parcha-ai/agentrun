---
packages: @parcha/agentrun-serve
kind: fix
---
A run whose folder is copied from its Archil disk into a new computer no longer fails at its start because the connection to the disk broke while a file was being read. The read goes on from where it broke, on up to five requests in all, for a closed connection and for a broken HTTP/2 stream or session alike. It goes on only while the disk gives the same ETag, size and time of last change for the file. When it can't, the run's error names the file and says the connection broke, or that the file changed. The folder's own record, which is read whole, is read again from its start within the same limits. A file that is not there, or that the disk refuses, is not asked for again, and stopping the run ends the read at once.
