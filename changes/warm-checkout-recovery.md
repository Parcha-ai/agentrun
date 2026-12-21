---
packages: repo
kind: fix
---
Keep completed repository checkouts when command output is unavailable, bound a warm borrow's fetch and check to its share of the checkout's time (a borrow past it runs again as a plain checkout, while the checkout of its tree keeps the rest of the time), and clean up unfinished temporary packs during refresh.
