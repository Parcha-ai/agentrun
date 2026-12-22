---
packages: @parcha/pi-browser
kind: fix
---
Browser approvals apply only while the request is held. Standalone observers can still ask without a recorder. Once recording stops, approvals stay disabled until the next recording. Under `ask` or `deny`, the durable adapter refuses browser calls when interception is unavailable.
