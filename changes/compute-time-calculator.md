---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: feature
---
The computer time calculator reports resource quantities and unheld time separately. Missing custody or missing prices on a metered attachment leave the observation incomplete. For a provider that bills for disk, missing disk size also leaves the observation incomplete while the computer is open or has accrued time. Known CPU and memory figures are retained. Agentless computers use the configured price. This change adds the calculation without changing how runs are metered.
