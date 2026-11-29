---
packages: @parcha/agentrun-serve
kind: feature
---
A read of a computer's file that one computerd read holds (up to 512 KiB) is one round trip: its first piece is asked together with its stat, where the stat came first. The stat's refusal (a link in the run's folder, a missing path, a folder) still wins. A bigger file starts again with the stat and checks its version around its pieces, as before.
