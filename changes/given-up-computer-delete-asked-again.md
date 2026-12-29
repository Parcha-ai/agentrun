---
packages: @parcha/agentrun-serve
kind: fix
---
A computer the run gave up, because its connection did not come back, is deleted again while the run goes on when its first delete fails. Before, its provider was asked again only when the run started a new computer and at the run's end, so on a long run it could stay on for hours. Now it is asked every 3 minutes, while the run goes on, until the delete is done. The run is not charged for that time, as before: its time ended at the computer's last answer.
