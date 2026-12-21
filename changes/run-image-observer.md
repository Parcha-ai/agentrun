---
packages: @parcha/agentrun-serve
kind: feature
---
Operators can set `AGENTRUN_RUN_IMAGE_GUARD=shadow` to send images returned by the host's read and computer screenshot tools to a signed run-image endpoint beside the launch hook. The observer defaults off. Busy or unavailable observers skip delivery without delaying or replacing tool results.
