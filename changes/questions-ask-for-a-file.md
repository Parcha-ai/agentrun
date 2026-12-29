---
packages: @parcha/agentrun-serve
kind: feature
---
Experimental, off by default: with `AGENTRUN_DEVICE_ANSWERS=file,photo,scan` and `AGENTRUN_MESSAGE_FILES=1` an agent's question can ask for a file, a photo or a scan (`wants`), and the answer names the upload (`answers[].given.file`). `features.device_answers` in `GET /v2/capabilities` lists the kinds. A run's share link leaves the given file out. Without the setting nothing changes.
