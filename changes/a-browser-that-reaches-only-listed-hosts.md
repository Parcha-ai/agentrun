---
packages: @parcha/agentrun-computer
kind: feature
---
`browser/Dockerfile` builds an image that runs one Chromium in a sandbox of its own and lets it reach only the hosts it is given, over HTTPS. The browser's DevTools are behind a relay that asks for a secret. No provider starts it yet.
