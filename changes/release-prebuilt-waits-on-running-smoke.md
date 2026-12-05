---
packages: repo
kind: ci
---
A release's verify job wastes less time on the merge queue's archives. Once the queue run's `release-archives` job ends, the archives it kept are all it keeps, so a run that kept none of this tree (its cuts were of other trees, as when a release is tagged after the queue cut) now leaves the verify job to build at once, where it used to wait out its 6 minutes for the smoke of those other trees first (beta.230). And a smoke already running on this tree's packed and signed archives is now waited for past the 6 minutes, up to 9 minutes from its start: it smokes up to three cuts in turn, about two and a half minutes each, and building the archives instead takes about 7. beta.233, the third cut of three, built for 6 min 48 s where the smoke kept its receipts 33 s after the wait ended.
