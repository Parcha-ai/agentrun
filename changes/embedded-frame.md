---
packages: @parcha/agentrun-computer
kind: feature
---
An embedded driver can advertise a 128 by 64 monochrome frame and bounded pauses between effects. Supply a string of 8192 binary digits in `frame` with `wat`. The image and optional audio share the 16 KiB program limit. Device receipts distinguish `frame` and `wait`. A missing display acknowledgement or an elapsed time shorter than the applied waits leaves the result uncertain. Check the device before considering another call.
