---
packages: @parcha/agentrun-serve
kind: fix
---

After a runner restarts a session within the same claim, its end still waits for the replacement session's outstanding model bookings. A late booking from the closed session cannot make that wait finish early and book a request at its hold before the answer can settle.
