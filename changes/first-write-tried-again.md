---
packages: @parcha/agentrun-serve
kind: fix
---
A run whose Archil disk is out for a moment as the run starts (429, a 5xx, or no answer) now starts: making the run's folder and saving its message are tried again for up to 30 seconds, where one failure ended the run. If the disk stays out, the run fails saying that the storage holding its files was unavailable, how often it was tried, and what Archil answered. A refusal, such as a bad account key, still fails at once.
