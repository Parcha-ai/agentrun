---
packages: repo
kind: ci
---
A release whose verify job starts while the merge queue is still packing or smoking its tree now takes the queue's archives as soon as they are ready for it. Two things made it build them itself instead. GitHub lists a queue run's `release-sign` and `release-smoke` jobs only once `release-archives`, which they need, has ended, and `scripts/release-prebuilt.mjs` read a job it could not see as one the run did not have, so it stopped waiting at once. And it waited for the whole smoke, which smokes each of the run's cuts in turn (up to three, about 2 minutes each), though it keeps each cut's receipts as that cut passes. A job not listed yet is now waited for while the run goes on, and this tree's receipts are taken as soon as the running smoke has kept them, once the archives were packed and signed. beta.227 (the first of three cuts) built for 7 minutes; its receipts were ready 3 min 42 s after it looked, and the whole smoke 8.5 minutes after.
