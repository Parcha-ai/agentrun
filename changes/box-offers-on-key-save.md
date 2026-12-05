---
packages: @parcha/agentrun-serve
kind: fix
---
A vendor's box now follows the keys you save in Settings → Computers without a restart. Before, a server listing a vendor's box in `AGENTRUN_BOXES` read its keys once at its start: a key saved afterwards showed the vendor ready in Settings → Computers, while capabilities' `places.boxes` still said `needs <KEY>` and a run whose place is that box was refused until the server restarted. Saving or removing a provider's keys, and saving or turning off the Archil settings (Archil's box needs its region), now reads the vendor boxes again, so capabilities and a run's start agree with Settings right away. Docker's box keeps the answer its probe gave at the start, as before.
