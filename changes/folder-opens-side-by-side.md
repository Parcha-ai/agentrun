---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: fix
---
A folder with several large files opens faster: up to four of them go into the computer at once, where each waited for the one before. The model still gets nothing before the whole folder is there.
