---
packages: @parcha/agentrun-serve
kind: fix
---
A media program's unpriced gateway fal job now frees its unpriced hold once it completes, as an unpriced fal tool call does. Before, each one kept its $3 hold on the run's cap for the rest of the run. A program of about ten such jobs held the whole cap, and its next step was refused with "has $0.00 available" on a run that had spent nothing.
The job's own submit marks its receipt (`unpricedSubmit`) when the gateway stated no charge for it, for at most five such jobs a run (`MEDIA_UNPRICED_MARKS`). Past them, each new unpriced job keeps its hold, so the run's cap still bounds its unpriced media work. Its collection then books a completed result that states no price at $0, which is what the gateway billed. A receipt recovered through the gateway's lookup after a lost submit answer carries no mark, and its charge stays unknown as before.
