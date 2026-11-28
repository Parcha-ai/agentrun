---
packages: @parcha/agentrun-computer
kind: feature
---
A stdio bridge to the computer daemon sends the requests made while a write is on its way together in the next write. A write can be a vendor round trip (on E2B, each one is an HTTP request to envd), so calls made at once no longer wait out one round trip each. Order is unchanged, and there is still one write at a time.
