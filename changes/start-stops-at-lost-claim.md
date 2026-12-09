---
packages: @parcha/agentrun-serve
kind: fix
---
A runner that loses a run's claim while the run's start is still on its way to the run's own process now stops that start: no process is spawned, no keys are opened, and no mount or slot is taken for a claim the runner no longer holds. Before, a start held up by a slow store went on and spawned the process after the claim was lost; its writes were refused, so nothing landed, but the process and its memory were spent for nothing.
The check reads the claim's signal, which the runner aborts as soon as it loses the claim (or closes), so it adds no store round trip. The start ends interrupted and the runner writes nothing for the lost claim: the run goes to whoever claims it next, as before.
