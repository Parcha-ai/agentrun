---
packages: repo
kind: ci
---
Wake tests now wait for a timer due by the expected deadline so the fake clock also fires callbacks rearmed after that deadline.
