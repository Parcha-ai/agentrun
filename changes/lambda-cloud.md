---
packages: @parcha/agentrun-computer, @parcha/agentrun-serve
kind: feature
---
Start GPU sandboxes on Lambda Cloud with a pinned SSH host key, a capacity check and a 15-minute boot window. Ports stay on the server's loopback interface and retain the same verified host key across instance refreshes. A timed-out or cancelled command warns if SSH cannot confirm that its processes stopped.
