---
packages: repo
kind: ci
---
The test that a box job seen queued for its limit cancels the release run now gives the watchdog step a clock that moves only when the step sleeps. The step reads the clock twice to count one read, and on the real clock the second could change in between: the test then read "seen queued 1s" where it wants "0s". The test now also checks that the second read, a second later, is the one that reaches the limit.
