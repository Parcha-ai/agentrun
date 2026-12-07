---
packages: @parcha/agentrun-computer
kind: fix
---
On a hosted computer whose vendor exec runs as a non-root user with passwordless sudo (Daytona), a file read past one chunk and a `tar.pull` now come through the vendor's download, as they were meant to, instead of the daemon's bridge. The copy the download fetches was root's alone (0600 in a 0700 directory), so Daytona's toolbox, which opens it as that user, got a 403 and every read fell back to the bridge without a word: a 10 MiB read took 36 s, where the download takes under a second. The copy is now given to the calling user, mode 0400, in a directory root owns that any user may pass through but only root may list or write (0711). The daemon's user can never read or write a copy, and a stage whose calling user is the daemon's user fails. A copy that still fails is said once per connection on the hosted provider's `onNote`, in the failing step's and the vendor's words, and the read still answers through the daemon.
