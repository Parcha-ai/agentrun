---
packages: @parcha/agentrun-computer
kind: fix
---
While a large folder of a Daytona or boxd computer is copied, a request that gets no answer is made again, twice at most. The archive goes on from the piece it was at, and one whose first request was lost is begun anew before the slow road is taken.
