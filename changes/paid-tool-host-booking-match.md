---
packages: @parcha/agentrun-serve
kind: fix
---
On a run with a hosted Jev binding, the cap's read of the child's spend beside the host now leaves out a paid tool only when the tool's ledger id is one the host booked: an open step's, a turn's charge, or an ordinary step it closed, at any charge. Before, any id was enough, so a paid tool written under an id the host never booked was counted by neither side, and an operator decision could be admitted above the run's cap. A tool with any other id, or with none, is now counted beside the host. The host keeps the ids of its ordinary paid steps on the runner's ledger row (`booked`), including steps closed at 0 (a call not sent, whose child settle may still be on its way), once each and across reclaims, and only on runs whose cap reads the child's spend; every other run's row is written as before.
