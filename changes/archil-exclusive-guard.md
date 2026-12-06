---
packages: repo
kind: ci
---
A box-recipe test now guards the Archil mount mode. archil 0.10.7 made a mount with no mode flag conditional, where every create, rename and delete waits for the server. The root helper names no mode, so the run's folder is exclusive only while the image pins an older client (0.10.1 today). If the pin moves to 0.10.7 or later and the helper's `archil mount` doesn't pass `--exclusive`, the test fails.
