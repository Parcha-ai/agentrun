---
packages: @parcha/agentrun-kernel
kind: fix
---
The run journal now marks a model request as stopped even when its price is known and no byte count was reported. The recorded cost stays the same.
