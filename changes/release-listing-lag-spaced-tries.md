---
packages: repo
kind: ci
---
The listing-lag table reads npm's time for each upload up to four times, 15 seconds apart, instead of twice back to back. The launcher is read seconds after npm lists it, and its full packument can still be the cached copy from before. Two reads in a row both got that copy, which left the launcher's lag unread.
