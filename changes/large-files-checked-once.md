---
packages: @parcha/agentrun-computer, @parcha/agentrun-kernel, @parcha/agentrun-serve
kind: fix
---
In a sandbox that syncs its folder with the run, one file that can't be checked in time no longer keeps the others from being saved. Each command answers its own output and exit code, followed by one line that names the file as not saved; files deleted since stay in the saved copy until that file is saved.
