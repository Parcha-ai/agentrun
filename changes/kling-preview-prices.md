---
packages: @parcha/agentrun-serve
kind: fix
---
Kling 4.5 Preview's text-to-video and reference-to-video are priced per second of video, like its image-to-video, and all three use fal's current list prices: $0.246 at 1080p and $0.066 at 480p (Draft Mode). A job whose `duration` is null stays without an exact price, and so does draft-to-video, whose input does not name a length.
