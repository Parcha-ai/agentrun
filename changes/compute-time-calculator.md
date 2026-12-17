---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: feature
---
The computer time calculator reports resource quantities and unheld time separately. Missing custody or missing prices on a metered attachment leave the observation incomplete. When a disk rate applies, a missing disk size leaves the observation incomplete while the computer is open or has accrued time. The calculator keeps known CPU and memory figures. Agentless computers use the configured price. This change adds the calculation without changing how runs are metered.
