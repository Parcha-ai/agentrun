---
packages: repo
kind: ci
---
Three test rows (a log line's write tried again, a stalled file read's connection closed, a waiting question's footer) wait up to 20 s for what they assert instead of a fixed time, so a busy machine does not fail them.
