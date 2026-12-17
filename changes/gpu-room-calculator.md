---
packages: @parcha/agentrun-serve, @parcha/agentrun-computer
kind: feature
---
The GPU deadline calculator accounts for concurrent devices and the time required to release them. A provider can list the models it may substitute for a generic request so the calculation reserves enough for the most expensive one. This change leaves GPU starts unchanged.
