---
packages: @parcha/agentrun-serve
kind: fix
---
A correction saved after a learned workflow was promoted now always holds that workflow, also when the clock stamped it in the same millisecond as the promotion or earlier. A promotion records the newest learning save it was decided on, and later corrections are told by the order of the saves, not by time. Promotions recorded before this are judged by time, as they were.
